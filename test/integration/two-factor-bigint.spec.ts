// Read when the entities are loaded, so set before the imports.
process.env.ESCALATED_USER_KEY_TYPE = 'bigint';

import { Secret, TOTP } from 'otpauth';
import { DataSource, Repository } from 'typeorm';
import { AgentProfile, TwoFactor } from '../../src/entities';
import { TwoFactorController } from '../../src/controllers/two-factor.controller';
import { AgentService } from '../../src/services/agent.service';
import { TwoFactorService } from '../../src/services/two-factor.service';
import { bootEscalatedModule } from './boot-escalated-module';

/** User IDs that a number cannot hold: better-sqlite3 reads each odd one as an even neighbour. */
const USER = '9007199254740993';
const NEIGHBOUR = '9007199254740992';

const code = (secret: string, steps = 0) =>
  new TOTP({ secret: Secret.fromBase32(secret), digits: 6, period: 30 }).generate({
    timestamp: Date.now() + steps * 30_000,
  });

describe('two-factor for user IDs above 2^53', () => {
  let source: DataSource;
  let service: TwoFactorService;
  let agents: AgentService;
  let controller: TwoFactorController;
  let profiles: Repository<AgentProfile>;

  beforeEach(async () => {
    const nest = await bootEscalatedModule({
      database: {
        type: 'better-sqlite3',
        database: ':memory:',
      },
      escalated: { access: { twoFactor: true }, twoFactor: { secret: 'test-two-factor-key' } },
    });
    source = nest.get(DataSource);
    await source.initialize();
    await source.synchronize();
    service = nest.get(TwoFactorService);
    agents = nest.get(AgentService);
    controller = nest.get(TwoFactorController);
    profiles = source.getRepository(AgentProfile);
  });
  afterEach(() => source.destroy());

  /** An enrolment that an earlier version left on the profile. */
  async function legacy(userId: string) {
    const secret = new Secret({ size: 20 }).base32;
    const { id } = await profiles.save({
      userId,
      twoFactorEnabled: true,
      twoFactorSecret: secret,
      twoFactorRecoveryCodes: ['OLD1-OLD2', 'OLD3-OLD4'],
    } as any);
    const untouched = async () =>
      expect(await profiles.findOneByOrFail({ id })).toMatchObject({
        twoFactorEnabled: true,
        twoFactorSecret: secret,
      });
    return { id, secret, untouched };
  }

  async function enrol(userId: string) {
    const { qr_uri, recovery_codes } = await service.setup(userId, 'user@example.com');
    const secret = new URL(qr_uri).searchParams.get('secret')!;
    expect(await service.confirm(userId, code(secret))).toEqual({ recovery_codes });
    return { secret, recovery: recovery_codes };
  }

  it('sets up, confirms, signs in with both kinds of code, disables and resets', async () => {
    const neighbour = await legacy(NEIGHBOUR);
    const { secret, recovery } = await enrol(USER);
    const enrolment = (await service.confirmedFor(USER))!;
    expect(await service.verifyAndConsume(enrolment, code(secret, 1))).toBe(true);
    expect(await service.useRecoveryCode(enrolment, recovery[0])).toBe(true);
    // Read again after another request used a code.
    const earlier = { ...enrolment } as TwoFactor;
    expect(await service.useRecoveryCode(enrolment, recovery[1])).toBe(true);
    expect(await service.useRecoveryCode(earlier, recovery[2])).toBe(true);
    await neighbour.untouched();

    await service.disableOwn(USER, (own) => {
      if (!service.recoveryCodesWithout(own, recovery[3])) throw new Error('needs a code');
    });
    expect(await service.confirmedFor(USER)).toBeNull();
    await enrol(USER);
    await service.reset(USER);
    expect(await service.confirmedFor(USER)).toBeNull();
    await neighbour.untouched();
  });

  it('moves an old enrolment, also after an interrupted move', async () => {
    const neighbour = await legacy(NEIGHBOUR);
    const { id, secret } = await legacy(USER);
    const left = await profiles.findOneByOrFail({ id });
    const cleared = async () =>
      expect(await profiles.findOneByOrFail({ id })).toMatchObject({
        twoFactorEnabled: false,
        twoFactorSecret: null,
        twoFactorRecoveryCodes: null,
      });
    const moved = (await service.confirmedFor(USER))!;
    await cleared();
    for (const use of [
      () => service.verifyAndConsume(moved, code(secret)),
      () => service.useRecoveryCode(moved, 'OLD1-OLD2'),
    ]) {
      const { twoFactorEnabled, twoFactorSecret, twoFactorRecoveryCodes } = left;
      await profiles.update(id, { twoFactorEnabled, twoFactorSecret, twoFactorRecoveryCodes });
      expect(await use()).toBe(true);
      await cleared();
    }
    await neighbour.untouched();
  });

  it('counts attempts of one user together, however the ID is written', async () => {
    await enrol(USER);
    const attempt = (id: string) =>
      controller
        .disable(
          { code: '000000x' },
          { user: { id }, session: {}, headers: { accept: 'application/json' } },
        )
        .catch((e) => e);
    for (const id of [USER, `0${USER}`, USER, `0${USER}`, USER]) {
      expect((await attempt(id)).getStatus()).toBe(422);
    }
    expect((await attempt(`0${USER}`)).getStatus()).toBe(429);
    expect((await attempt(NEIGHBOUR))?.getStatus?.()).not.toBe(429);
  });

  it('names the right user in the log', async () => {
    const { recovery } = await enrol(USER);
    const log = jest.spyOn((controller as any).logger, 'log');
    const request = { user: { id: USER }, session: {}, headers: { accept: 'application/json' } };
    const body = { code: '000000x' };
    await expect(controller.verify(body, request)).rejects.toThrow();
    await expect(controller.disable(body, request)).rejects.toThrow();
    const refused = `Two-factor code refused for user ${USER} from unknown`;
    expect(log.mock.calls).toEqual([[refused], [refused]]);

    const enrolment = (await service.confirmedFor(USER))!;
    jest.spyOn(service as any, 'clearProfile').mockRejectedValue(new Error('connection lost'));
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation();
    expect(await service.useRecoveryCode(enrolment, recovery[0])).toBe(true);
    expect(warn.mock.calls[0][0]).toContain(`enrolment ${enrolment.id}: connection lost`);
  });

  it('gives a profile to another user, and tells neighbouring IDs apart', async () => {
    const { id, secret, untouched } = await legacy(USER);
    await agents.update(id, { userId: USER, displayName: 'Same user' });
    await agents.update(id, { userId: `0${USER}`, displayName: 'Same user' });
    await untouched();

    await agents.update(id, { userId: NEIGHBOUR });
    expect((await profiles.findOneBy({ userId: NEIGHBOUR }))?.id).toBe(id);
    expect(await profiles.findOneBy({ userId: USER })).toBeNull();
    expect(await service.confirmedFor(NEIGHBOUR)).toBeNull();
    const kept = (await service.confirmedFor(USER))!;
    expect(service.acceptedStep(kept, code(secret))).not.toBeNull();
  });
});
