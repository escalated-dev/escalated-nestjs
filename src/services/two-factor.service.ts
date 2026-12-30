import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  EntityTarget,
  FindOperator,
  FindOptionsWhere,
  IsNull,
  LessThan,
  Not,
  Or,
  QueryFailedError,
  Raw,
  Repository,
} from 'typeorm';
import { randomBytes, timingSafeEqual } from 'crypto';
import { Secret, TOTP } from 'otpauth';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../config/escalated.config';
import { comparableUserId, type UserId } from '../config/user-id-column';
import { AgentProfile } from '../entities/agent-profile.entity';
import { TwoFactor } from '../entities/two-factor.entity';
import { accessFeatureEnabled } from '../access/access-features';
import { SecretBox } from '../access/secret-box';
import { SettingsService } from './settings.service';

/** TOTP as RFC 6238 and escalated-laravel: SHA-1, 6 digits, 30-second steps. */
const PERIOD = 30;
const DIGITS = 6;
/** Steps of clock drift accepted either side of now. */
export const TWO_FACTOR_WINDOW = 1;

function truthy(value: unknown): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    String(value ?? '')
      .trim()
      .toLowerCase(),
  );
}

/** Whether a write was refused by a unique constraint (PostgreSQL, MySQL and MariaDB, SQLite). */
export function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const { code, message } = error.driverError as { code?: string; message?: string };
  return (
    code === '23505' || code === 'ER_DUP_ENTRY' || /UNIQUE constraint failed/.test(message ?? '')
  );
}

/**
 * Criteria for a read or a write, none of them missing: TypeORM can be told to
 * ignore missing ones, and would then use every row.
 */
export function exactly<T extends object>(criteria: T): T {
  for (const [name, value] of Object.entries(criteria)) {
    if (value === null || value === undefined || value === '') {
      throw new Error(`Escalated: ${name} is missing.`);
    }
  }
  return criteria;
}

const replaced = () =>
  new ConflictException(
    'Another two-factor setup was started at the same moment. Please try again.',
  );

/**
 * Two-factor authentication (ADR 2026-10-29-configurable-access-features):
 * TOTP through the `otpauth` library, single-use recovery codes, and the
 * enrolment a staff user keeps in `escalated_two_factor`, sealed at rest.
 */
@Injectable()
export class TwoFactorService {
  private readonly logger = new Logger('EscalatedTwoFactor');
  private box?: SecretBox;

  constructor(
    @InjectRepository(TwoFactor) private readonly enrolments: Repository<TwoFactor>,
    @InjectRepository(AgentProfile) private readonly profiles: Repository<AgentProfile>,
    @Optional() private readonly settings?: SettingsService,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  /** Whether two-factor is switched on for this install. */
  enabled(): boolean {
    return accessFeatureEnabled(this.options, 'two_factor');
  }

  /**
   * Whether staff must enrol: the `two_factor_required` setting once an admin
   * has saved it, else `twoFactor.required` / `ESCALATED_TWO_FACTOR_REQUIRED`.
   * Only while the switch is on.
   */
  async required(): Promise<boolean> {
    if (!this.enabled()) return false;
    const configured =
      this.options?.twoFactor?.required ?? truthy(process.env.ESCALATED_TWO_FACTOR_REQUIRED);
    if (!this.settings) return configured;
    try {
      const saved = await this.settings.get('two_factor_required');
      return saved === null || saved === undefined || saved === '' ? configured : truthy(saved);
    } catch {
      return configured;
    }
  }

  /** A random 32-character base32 secret (160 bits, the RFC 4226 recommendation). */
  generateSecret(): string {
    return new Secret({ size: 20 }).base32;
  }

  /** Eight random single-use recovery codes. */
  generateRecoveryCodes(): string[] {
    const part = () => randomBytes(4).toString('hex').toUpperCase();
    return Array.from({ length: 8 }, () => `${part()}-${part()}`);
  }

  /** The `otpauth://` URI an authenticator app reads. */
  qrUri(secret: string, label: string): string {
    const issuer =
      this.options?.twoFactor?.issuer ||
      process.env.ESCALATED_TWO_FACTOR_ISSUER ||
      this.options?.appName ||
      'Escalated';
    return this.totp(secret, label, issuer).toString();
  }

  /**
   * The time step a code is valid for right now (one step of drift either
   * side), or null. No replay check: see `verifyAndConsume`.
   */
  codeStep(secret: string, code: string, now = Date.now()): number | null {
    const token = String(code ?? '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(token)) return null;
    const delta = this.totp(secret).validate({
      token,
      timestamp: now,
      window: TWO_FACTOR_WINDOW,
    });
    return delta === null ? null : Math.floor(now / 1000 / PERIOD) + delta;
  }

  /** The time step of a code an enrolment accepts now, or null. A step works once. */
  acceptedStep(enrolment: TwoFactor, code: string): number | null {
    const step = this.codeStep(this.open(enrolment.secret), code);
    if (step === null) return null;
    if (enrolment.lastUsedStep !== null && enrolment.lastUsedStep !== undefined) {
      if (step <= Number(enrolment.lastUsedStep)) return null;
    }
    return step;
  }

  /** The recovery codes left once `code` is used, or null when it matches none. */
  recoveryCodesWithout(enrolment: TwoFactor, code: string): string[] | null {
    const given = Buffer.from(
      String(code ?? '')
        .trim()
        .toUpperCase(),
    );
    if (!given.length) return null;
    const codes = this.recoveryCodes(enrolment);
    const index = codes.findIndex((candidate) => {
      const expected = Buffer.from(candidate.toUpperCase());
      return expected.length === given.length && timingSafeEqual(expected, given);
    });
    if (index < 0) return null;
    codes.splice(index, 1);
    return codes;
  }

  /**
   * Checks a code for an enrolment and records its time step, refusing a step
   * at or before the last one accepted, so a code works once.
   */
  async verifyAndConsume(enrolment: TwoFactor, code: string): Promise<boolean> {
    // The user ID is only checked, not compared: a driver may round a large one it reads.
    const { id } = exactly({ id: enrolment.id, userId: enrolment.userId });
    const step = this.acceptedStep(enrolment, code);
    if (step === null) return false;
    // Only advance from the step read, so two requests with one code cannot both pass.
    const result = await this.enrolments.update(
      { id, lastUsedStep: Or(IsNull(), LessThan(step)) },
      { lastUsedStep: step },
    );
    if (result.affected !== 1) return false;
    enrolment.lastUsedStep = step;
    await this.finishMove(enrolment);
    return true;
  }

  /** Uses a recovery code: true, and it is removed, when it matches one. */
  async useRecoveryCode(enrolment: TwoFactor, code: string): Promise<boolean> {
    const { id } = exactly({ id: enrolment.id, userId: enrolment.userId });
    let current: TwoFactor | null = enrolment;
    // Each miss means that another of the few codes was used, so this ends.
    for (let attempt = 0; current && attempt < 10; attempt += 1) {
      const codes = this.recoveryCodesWithout(current, code);
      if (!codes) return false;
      const recoveryCodes = this.seal(JSON.stringify(codes));
      // Only replace the codes read, so two requests with one code cannot both pass.
      const result = await this.enrolments.update(
        exactly({ id, recoveryCodes: current.recoveryCodes! }),
        { recoveryCodes },
      );
      if (result.affected === 1) {
        enrolment.recoveryCodes = recoveryCodes;
        await this.finishMove(enrolment);
        return true;
      }
      current = await this.stored(TwoFactor, { id });
    }
    return false;
  }

  /** The user's unused recovery codes. */
  recoveryCodes(enrolment: TwoFactor): string[] {
    if (!enrolment.recoveryCodes) return [];
    try {
      const codes = JSON.parse(this.open(enrolment.recoveryCodes));
      return Array.isArray(codes) ? codes.map(String) : [];
    } catch {
      return [];
    }
  }

  /**
   * The user's confirmed enrolment, or null when there certainly is none; throws
   * when that is unclear. An enrolment made on the agent profile before this table
   * existed is moved here, sealed, on first use.
   */
  async confirmedFor(user: UserId | null | undefined): Promise<TwoFactor | null> {
    if (user === null || user === undefined || user === '') return null;
    const userId = comparableUserId(user);
    const confirmed = { userId, confirmedAt: Not(IsNull()) };
    // What nearly every request needs. The rest is for users who have none here.
    const known = await this.stored(TwoFactor, confirmed);
    if (known) return known;
    let failure: unknown;
    for (let attempt = 0; ; attempt += 1) {
      // The profile first: a move stores the enrolment before it clears the profile, so an
      // enrolment that is gone from the profile is found here, unless it was removed.
      const profile = await this.stored(AgentProfile, { userId });
      const enrolment = await this.stored(TwoFactor, confirmed);
      if (enrolment) {
        if (attempt > 0) {
          await this.clearProfile(userId, true);
          this.logger.log(`Moved user ${userId}'s two-factor enrolment to escalated_two_factor.`);
        }
        return enrolment;
      }
      if (!profile?.twoFactorEnabled || !profile.twoFactorSecret) return null;
      if (attempt === 3) {
        throw (
          failure ??
          new ConflictException('Two-factor authentication has changed. Please try again.')
        );
      }
      try {
        await this.storeWhileEnabled(profile, userId);
      } catch (error) {
        // Mostly because another request has just stored it: look again.
        failure = error;
      }
    }
  }

  async pendingFor(userId: UserId): Promise<TwoFactor | null> {
    return this.stored(TwoFactor, { userId: comparableUserId(userId), confirmedAt: IsNull() });
  }

  /**
   * Starts an enrolment: a pending secret and recovery codes. Refused while a
   * confirmed one exists (disable it first).
   */
  async setup(user: UserId, label: string): Promise<{ qr_uri: string; recovery_codes: string[] }> {
    const userId = comparableUserId(user);
    // Read before anything else, and the only one replaced: a newer one may already be shown.
    const older = await this.stored(TwoFactor, { userId });
    if (await this.confirmedFor(userId)) {
      throw new BadRequestException(
        'Two-factor authentication is already enabled. Disable it first to set it up again.',
      );
    }
    if (older) await this.enrolments.delete(exactly({ id: older.id, confirmedAt: IsNull() }));
    const secret = this.generateSecret();
    const recoveryCodes = this.generateRecoveryCodes();
    const pending = this.enrolments.create({
      userId,
      secret: this.seal(secret),
      recoveryCodes: this.seal(JSON.stringify(recoveryCodes)),
      confirmedAt: null,
      lastUsedStep: null,
    });
    try {
      await this.enrolments.save(pending, { transaction: false });
    } catch (error) {
      const found = await this.stored(TwoFactor, { userId }).catch(() => null);
      if (found?.secret === pending.secret) {
        // Stored before the error: nobody has seen this setup.
        await this.enrolments.delete(exactly({ id: found.id, confirmedAt: IsNull() }));
      } else if (isUniqueViolation(error)) {
        throw replaced();
      }
      throw error;
    }
    // Others see the row before `save` returns, and may have replaced it by now. It is
    // stored, so when this cannot be read the setup is still shown.
    const kept = await this.stored(TwoFactor, { userId }).catch(() => pending);
    if (kept?.secret !== pending.secret) throw replaced();
    return { qr_uri: this.qrUri(secret, label), recovery_codes: recoveryCodes };
  }

  /**
   * Confirms the pending enrolment with a first code. Returns its recovery
   * codes, or null when there is no pending enrolment or the code is wrong.
   */
  async confirm(userId: UserId, code: string): Promise<{ recovery_codes: string[] } | null> {
    const pending = await this.pendingFor(userId);
    const step = pending && this.acceptedStep(pending, code);
    if (!pending || step === null) return null;
    // One write, only as read: another setup may have replaced it, or another request
    // confirmed it, since. When it fails, the code is still unused.
    const result = await this.enrolments.update(
      exactly({
        id: pending.id,
        confirmedAt: IsNull(),
        lastUsedStep: pending.lastUsedStep ?? IsNull(),
      }),
      { confirmedAt: new Date(), lastUsedStep: step },
    );
    if (result.affected !== 1) return null;
    return { recovery_codes: this.recoveryCodes(pending) };
  }

  /**
   * Removes the signed-in user's own enrolment. For a confirmed one `verify` must
   * accept a code, by throwing unless `acceptedStep` or `recoveryCodesWithout`
   * does. The code is not recorded: the enrolment is deleted only as it was read,
   * so a code used meanwhile, or a setup confirmed meanwhile, is checked again.
   */
  async disableOwn(
    user: UserId,
    verify: (enrolment: TwoFactor) => void | Promise<void>,
  ): Promise<void> {
    const userId = comparableUserId(user);
    // Moves an enrolment still on the agent profile here, so it needs a code too.
    const first = (await this.confirmedFor(userId)) ?? (await this.stored(TwoFactor, { userId }));
    if (!first) return this.clearProfile(userId, false);
    let enrolment = first;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (enrolment.confirmedAt) await verify(enrolment);
      // First, so what is left there can never bring a removed enrolment back.
      await this.clearProfile(userId, !!enrolment.confirmedAt);
      const removed = await this.enrolments.delete(
        exactly({
          id: enrolment.id,
          confirmedAt: enrolment.confirmedAt ? Not(IsNull()) : IsNull(),
          lastUsedStep: enrolment.lastUsedStep ?? IsNull(),
          recoveryCodes: enrolment.recoveryCodes ?? IsNull(),
        }),
      );
      if (removed.affected === 1) return;
      const now = await this.stored(TwoFactor, { userId });
      if (!now) return;
      // Removed by another request, and a new setup was started: not the one to remove.
      if (now.id !== first.id) break;
      enrolment = now;
    }
    throw new ConflictException('Two-factor authentication has changed. Please try again.');
  }

  /**
   * A row as stored now. Read from the primary and past TypeORM's query cache: a
   * replica or a cached answer may miss an enrolment, which would then be skipped
   * at sign-in or removed without a code.
   */
  private async stored<T extends TwoFactor | AgentProfile>(
    entity: EntityTarget<T>,
    where: FindOptionsWhere<T>,
  ): Promise<T | null> {
    const runner = this.enrolments.manager.connection.createQueryRunner('master');
    try {
      return await runner.manager
        .getRepository(entity)
        .findOne({ where: exactly(where), cache: false });
    } finally {
      await runner.release();
    }
  }

  /** Removes a user's enrolment without a code (a reset for a lost device). */
  async disable(user: UserId): Promise<void> {
    const userId = comparableUserId(user);
    // First, so that it cannot be moved again: see `storeWhileEnabled`.
    await this.clearProfile(userId, true);
    // By its ID, as `disableOwn`: in opposite orders the two could deadlock on MySQL.
    const enrolment = await this.stored(TwoFactor, { userId });
    if (enrolment) await this.enrolments.delete(exactly({ id: enrolment.id }));
  }

  /**
   * Clears what earlier versions kept on the agent profile: an unfinished setup,
   * and with `enabled` also an enrolment that was in use.
   */
  private async clearProfile(userId: UserId | FindOperator<any>, enabled: boolean): Promise<void> {
    // Changed by its ID: MySQL then locks the row before the index on the user ID, as a
    // hand-over does. In opposite orders the two could deadlock.
    const profile = await this.stored(AgentProfile, { userId });
    if (!profile) return;
    const { id } = profile;
    // Nothing is stored there any more, so what is absent now stays absent.
    if (!profile.twoFactorEnabled) {
      if (profile.twoFactorSecret === null) return;
      await this.profiles.update(
        exactly({ id, userId, twoFactorEnabled: false, twoFactorSecret: Not(IsNull()) }),
        { twoFactorSecret: null as any, twoFactorRecoveryCodes: null as any },
      );
      return;
    }
    if (!enabled) return;
    await this.profiles.update(exactly({ id, userId, twoFactorEnabled: true }), {
      twoFactorEnabled: false,
      twoFactorSecret: null as any,
      twoFactorRecoveryCodes: null as any,
    });
  }

  /**
   * Clears the agent profile when moving the enrolment stopped after it was stored.
   * The code has been used by now, so an error here does not refuse it.
   */
  private async finishMove(enrolment: TwoFactor): Promise<void> {
    if (!enrolment.confirmedAt) return;
    try {
      // Of the user stored with the enrolment, compared in the database.
      const owner = this.enrolments
        .createQueryBuilder('enrolment')
        .select('enrolment.userId')
        .where('enrolment.id = :enrolmentId')
        .getQuery();
      const owned = Raw((userId) => `${userId} = (${owner})`, { enrolmentId: enrolment.id });
      await this.clearProfile(owned, true);
    } catch (error) {
      this.logger.warn(
        `Could not clear the earlier data of two-factor enrolment ${enrolment.id}: ${(error as Error).message}`,
      );
    }
  }

  /** An admin's reset of a user's enrolment, as Laravel's `escalated:two-factor:reset`. */
  async reset(userId: UserId): Promise<void> {
    await this.disable(userId);
  }

  /** @deprecated Use `confirmedFor`. */
  async isEnabled(userId: UserId): Promise<boolean> {
    return !!(await this.confirmedFor(userId));
  }

  /**
   * Stores the enrolment read from an agent profile, in one statement that does
   * nothing unless the profile is still enabled and still the same user's. It locks
   * the profile until the enrolment is stored (SQLite writes one at a time). A removal
   * clears the profile before it deletes the enrolment, so it either comes first, and
   * nothing is stored, or waits and finds the enrolment stored here.
   */
  private async storeWhileEnabled(profile: AgentProfile, userId: UserId): Promise<void> {
    const { connection } = this.enrolments.manager;
    const { driver } = connection;
    const enrolments = connection.getMetadata(TwoFactor);
    const confirmedAt = enrolments.findColumnWithPropertyName('confirmedAt')!;
    const table = enrolments.tablePath.split('.').map((part) => driver.escape(part));
    const columns = ['userId', 'secret', 'recoveryCodes', 'confirmedAt'].map((property) =>
      driver.escape(enrolments.findColumnWithPropertyName(property)!.databaseName),
    );
    const runner = connection.createQueryRunner('master');
    try {
      const enabled = runner.manager
        .createQueryBuilder(AgentProfile, 'profile')
        .select('profile.userId')
        .addSelect(':secret', 'secret')
        .addSelect(':recoveryCodes', 'recovery_codes')
        .addSelect(':confirmedAt', 'confirmed_at')
        .where('profile.id = :id AND profile.userId = :userId')
        .andWhere('profile.twoFactorEnabled = :enabled')
        .setParameters({
          secret: this.seal(profile.twoFactorSecret),
          recoveryCodes: this.seal(JSON.stringify(profile.twoFactorRecoveryCodes ?? [])),
          confirmedAt: driver.preparePersistentValue(new Date(), confirmedAt),
          id: profile.id,
          userId,
          enabled: true,
        });
      if (!/sqlite|sqljs/.test(connection.options.type)) enabled.setLock('pessimistic_write');
      const [select, parameters] = enabled.getQueryAndParameters();
      await runner.query(
        `INSERT INTO ${table.join('.')} (${columns.join(', ')}) ${select}`,
        parameters,
      );
    } finally {
      await runner.release();
    }
  }

  private totp(secret: string, label = 'Escalated', issuer = 'Escalated'): TOTP {
    return new TOTP({
      issuer,
      label,
      algorithm: 'SHA1',
      digits: DIGITS,
      period: PERIOD,
      secret: Secret.fromBase32(secret),
    });
  }

  private secretBox(): SecretBox {
    if (!this.box) {
      const key =
        this.options?.twoFactor?.secret ||
        process.env.ESCALATED_TWO_FACTOR_SECRET ||
        this.options?.guestAccess?.secret ||
        process.env.ESCALATED_GUEST_ACCESS_SECRET ||
        this.options?.inbound?.replySecret;
      if (!key) {
        throw new Error(
          'Two-factor authentication needs a key to seal secrets: set twoFactor.secret or ESCALATED_TWO_FACTOR_SECRET.',
        );
      }
      this.box = new SecretBox(key);
    }
    return this.box;
  }

  private seal(value: string): string {
    return this.secretBox().seal(value);
  }

  private open(value: string): string {
    return this.secretBox().open(value);
  }
}
