// Read when the entities are loaded, so set before the imports.
process.env.ESCALATED_USER_KEY_TYPE = 'string';

import { Secret, TOTP } from 'otpauth';
import { DataSource, DataSourceOptions, Repository } from 'typeorm';
import { seedRolesAndPermissions } from '../../src/access/permission-seed';
import { TwoFactorController } from '../../src/controllers/two-factor.controller';
import { AgentProfile, Role, TwoFactor } from '../../src/entities';
import { AgentService } from '../../src/services/agent.service';
import { AgentStatusService } from '../../src/services/agent-status.service';
import { RoleService } from '../../src/services/role.service';
import { TwoFactorService } from '../../src/services/two-factor.service';
import { UiDataService } from '../../src/ui/ui-data.service';
import { bootEscalatedModule } from './boot-escalated-module';
import { guardFor } from './ui-harness';

jest.setTimeout(120000);

/** Also on PostgreSQL and MySQL when their URLs are set, as in CI. */
const databases: Array<[string, DataSourceOptions]> = [
  ['SQLite', { type: 'better-sqlite3', database: ':memory:' }],
];
if (process.env.ESCALATED_TEST_POSTGRES_URL)
  databases.push([
    'PostgreSQL',
    { type: 'postgres', url: process.env.ESCALATED_TEST_POSTGRES_URL, dropSchema: true },
  ]);
if (process.env.ESCALATED_TEST_MYSQL_URL)
  databases.push([
    'MySQL',
    { type: 'mysql', url: process.env.ESCALATED_TEST_MYSQL_URL, dropSchema: true },
  ]);

const JSON_ONLY = { accept: 'application/json' };

const code = (secret: string) =>
  new TOTP({ secret: Secret.fromBase32(secret), digits: 6, period: 30 }).generate();

describe.each(databases)('two-factor for string user IDs on %s', (_name, database) => {
  let nest: Awaited<ReturnType<typeof bootEscalatedModule>>;
  let source: DataSource;
  let service: TwoFactorService;
  let agents: AgentService;
  let profiles: Repository<AgentProfile>;
  let enrolments: Repository<TwoFactor>;

  beforeEach(async () => {
    nest = await bootEscalatedModule({
      database,
      escalated: {
        access: { twoFactor: true, rolesPermissions: true },
        twoFactor: { secret: 'test-two-factor-key' },
        adminGuard: guardFor('admin'),
        agentGuard: guardFor('agent'),
        ui: { enabled: true },
      },
    });
    source = nest.get(DataSource);
    await source.initialize();
    await source.synchronize();
    service = nest.get(TwoFactorService);
    agents = nest.get(AgentService);
    profiles = source.getRepository(AgentProfile);
    enrolments = source.getRepository(TwoFactor);
  });
  afterEach(async () => {
    if (source.isInitialized) await source.destroy();
  });

  /** An enrolment that an earlier version left on the profile. */
  async function legacy(userId: number | string) {
    const secret = new Secret({ size: 20 }).base32;
    const { id } = await profiles.save({
      userId,
      twoFactorEnabled: true,
      twoFactorSecret: secret,
      twoFactorRecoveryCodes: ['OLD1-OLD2', 'OLD3-OLD4'],
    } as any);
    return { id, secret };
  }

  // Both ways of keeping the other user's enrolment: on the profile, and moved.
  it.each([false, true])("leaves user '042' alone (moved: %s)", async (moved) => {
    const other = await legacy('042');
    const mine = await legacy(42);
    if (moved) expect(await service.confirmedFor('042')).not.toBeNull();
    const rows = async () => [
      await profiles.findOneByOrFail({ id: other.id }),
      await enrolments.findOneBy({ userId: '042' }),
    ];
    const before = await rows();

    const enrolment = (await service.confirmedFor(42))!;
    expect(await service.verifyAndConsume(enrolment, code(mine.secret))).toBe(true);
    expect(await service.useRecoveryCode(enrolment, 'OLD1-OLD2')).toBe(true);
    expect(await profiles.findOneByOrFail({ id: mine.id })).toMatchObject({
      twoFactorEnabled: false,
      twoFactorSecret: null,
    });
    expect(await rows()).toEqual(before);

    await service.disableOwn(42, (own) => {
      if (!service.recoveryCodesWithout(own, 'OLD3-OLD4')) throw new Error('needs a code');
    });
    expect(await service.confirmedFor(42)).toBeNull();
    const { qr_uri } = await service.setup(42, 'user@example.com');
    expect(await service.pendingFor(42)).not.toBeNull();
    const secret = new URL(qr_uri).searchParams.get('secret')!;
    expect(await service.confirm(42, code(secret))).not.toBeNull();
    await service.reset(42);
    expect(await service.confirmedFor(42)).toBeNull();
    expect(await rows()).toEqual(before);
  });

  it('gives a profile away without touching the one of user 042', async () => {
    const other = await legacy('042');
    const mine = await legacy(42);
    const before = await profiles.findOneByOrFail({ id: other.id });
    await agents.update(mine.id, { userId: 42, displayName: 'Same user' });
    expect((await profiles.findOneByOrFail({ id: mine.id })).twoFactorSecret).toBe(mine.secret);
    await agents.update(mine.id, { userId: 7 });
    expect(await service.confirmedFor(7)).toBeNull();
    const kept = (await service.confirmedFor(42))!;
    expect(service.acceptedStep(kept, code(mine.secret))).not.toBeNull();
    expect(await profiles.findOneByOrFail({ id: other.id })).toEqual(before);
  });

  const attempt = (id: string) =>
    nest
      .get(TwoFactorController)
      .disable({ code: '000000x' }, { user: { id }, session: {}, headers: JSON_ONLY })
      .catch((error) => error.getStatus?.() ?? error.message);

  it('counts no attempts while there is no code to guess', async () => {
    await service.setup('Alice', 'alice@example.com');
    for (let time = 0; time < 7; time += 1) {
      expect(await attempt('Alice')).toEqual({ enabled: false });
    }
  });

  it('counts attempts per enrolment, whichever user IDs the database finds it by', async () => {
    await service.setup('Alice', 'alice@example.com');
    await enrolments.update({ userId: 'Alice' }, { confirmedAt: new Date() });
    // MySQL's default collation ignores case.
    const other = database.type === 'mysql' ? 'alice' : 'Alice';
    for (const id of ['Alice', other, 'Alice', other, 'Alice']) {
      expect(await attempt(id)).toBe(422);
    }
    expect(await attempt(other)).toBe(429);

    // An old enrolment that cannot be moved is not removed or passed.
    const { id } = await legacy('Bob');
    jest.spyOn(service as any, 'storeWhileEnabled').mockRejectedValue(new Error('connection lost'));
    expect(await attempt('Bob')).toBe('connection lost');
    expect((await profiles.findOneByOrFail({ id })).twoFactorEnabled).toBe(true);
  });

  it("does not let user 42 in with the role of user '042'", async () => {
    const roles = source.getRepository(Role);
    await seedRolesAndPermissions(source.manager);
    const { id: roleId } = await roles.findOneByOrFail({ slug: 'admin' });
    const { id } = await profiles.save({ userId: '042', roleId } as any);
    await service.setup('042', 'other@example.com');
    await enrolments.update({ userId: '042' }, { confirmedAt: new Date() });

    const app = nest.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    try {
      const base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
      // The host guard of these tests gives the ID as a number.
      const open = async (user: number) =>
        (
          await fetch(`${base}/escalated/admin/departments`, {
            headers: { ...JSON_ONLY, 'x-role': 'admin,agent', 'x-user': String(user) },
          })
        ).status;
      expect(await open(42)).toBe(403);

      // Neither do the other lookups take one for the other.
      await expect(agents.findByUserId(42)).rejects.toThrow('not found');
      expect(await nest.get(AgentStatusService).get(42)).toBe('offline');
      await nest.get(RoleService).assignRole(42, 'admin');
      expect((await profiles.findOneByOrFail({ id })).userId).toBe('042');
      expect(await profiles.count()).toBe(2);
      expect(await open(42)).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('hands a profile over with the role that was read, not one given meanwhile', async () => {
    await seedRolesAndPermissions(source.manager);
    const roles = source.getRepository(Role);
    const { id: admin } = await roles.findOneByOrFail({ slug: 'admin' });
    const { id } = await profiles.save({ userId: 'user-0' } as any);
    const update = profiles.update.bind(profiles);
    jest.spyOn(profiles, 'update').mockImplementationOnce(async (...args) => {
      await update(id, { roleId: admin });
      return update(...args);
    });
    await expect(agents.update(id, { userId: 'user-1' })).rejects.toMatchObject({ status: 409 });
    expect(await profiles.findOneByOrFail({ id })).toMatchObject({
      userId: 'user-0',
      roleId: admin,
    });
    // Asked again, now that the role is known; and a role that is sent always counts.
    await agents.update(id, { userId: 'user-1' });
    expect(await profiles.findOneByOrFail({ id })).toMatchObject({
      userId: 'user-1',
      roleId: admin,
    });
    await agents.update(id, { userId: 'user-2', roleId: null as any });
    expect(await profiles.findOneByOrFail({ id })).toMatchObject({
      userId: 'user-2',
      roleId: null,
    });
  });

  it('does not report a change as made when the profile was away and came back', async () => {
    await seedRolesAndPermissions(source.manager);
    const { id: admin } = await source.getRepository(Role).findOneByOrFail({ slug: 'admin' });
    const { id } = await profiles.save({ userId: 'user-0', roleId: admin } as any);
    const update = profiles.update.bind(profiles);
    const awayAndBack = () =>
      jest.spyOn(profiles, 'update').mockImplementationOnce(async (...args) => {
        await update(id, { userId: 'user-1' });
        const result = await update(...args);
        await update(id, { userId: 'user-0' });
        return result;
      });
    awayAndBack();
    const set = nest.get(UiDataService).setProfileRole('user-0', null);
    await expect(set).rejects.toMatchObject({ status: 409 });
    awayAndBack();
    const updated = agents.update(id, { userId: 'user-0', roleId: null as any });
    await expect(updated).rejects.toMatchObject({ status: 409 });
    expect((await profiles.findOneByOrFail({ id })).roleId).toBe(admin);
    awayAndBack();
    const deactivated = agents.update(id, { userId: 'user-0', isActive: false });
    await expect(deactivated).rejects.toMatchObject({ status: 409 });

    // What MySQL can report for values that were the same already.
    const unchanged = { affected: 0, raw: [], generatedMaps: [] };
    jest.spyOn(profiles, 'update').mockResolvedValueOnce(unchanged);
    await nest.get(UiDataService).setProfileRole('user-0', admin);
    jest.spyOn(profiles, 'update').mockResolvedValueOnce(unchanged);
    const same = { roleId: admin, isActive: true, displayName: null as any, avatar: undefined };
    await agents.update(id, { userId: 'user-0', ...same });
  });

  it('gives no role to the next user of a profile', async () => {
    await seedRolesAndPermissions(source.manager);
    const { id: roleId } = await source.getRepository(Role).findOneByOrFail({ slug: 'admin' });
    const { id } = await profiles.save({ userId: 'user-0' } as any);
    const update = profiles.update.bind(profiles);
    const giveAway = (next: string) =>
      jest.spyOn(profiles, 'update').mockImplementationOnce(async (...args) => {
        await update(id, { userId: next });
        return update(...args);
      });
    // What a lagging replica or the query cache would still answer.
    jest.spyOn(profiles, 'existsBy').mockResolvedValue(true);
    giveAway('user-1');
    const assigned = nest.get(RoleService).assignRole('user-0', 'admin');
    await expect(assigned).rejects.toMatchObject({ status: 409 });
    giveAway('user-2');
    const set = nest.get(UiDataService).setProfileRole('user-1', roleId);
    await expect(set).rejects.toMatchObject({ status: 409 });
    expect(await profiles.findOneByOrFail({ id })).toMatchObject({
      userId: 'user-2',
      roleId: null,
    });
    await nest.get(UiDataService).setProfileRole('user-2', roleId);
    expect((await profiles.findOneByOrFail({ id })).roleId).toBe(roleId);
  });
});
