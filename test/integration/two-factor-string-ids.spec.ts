// Read when the entities are loaded, so set before the imports.
process.env.ESCALATED_USER_KEY_TYPE = 'string';

import { Secret, TOTP } from 'otpauth';
import { DataSource, DataSourceOptions, Repository } from 'typeorm';
import { AgentProfile, TwoFactor } from '../../src/entities';
import { AgentService } from '../../src/services/agent.service';
import { TwoFactorService } from '../../src/services/two-factor.service';
import { bootEscalatedModule } from './boot-escalated-module';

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

const code = (secret: string) =>
  new TOTP({ secret: Secret.fromBase32(secret), digits: 6, period: 30 }).generate();

describe.each(databases)('two-factor for string user IDs on %s', (_name, database) => {
  let source: DataSource;
  let service: TwoFactorService;
  let agents: AgentService;
  let profiles: Repository<AgentProfile>;
  let enrolments: Repository<TwoFactor>;

  beforeEach(async () => {
    const nest = await bootEscalatedModule({
      database,
      escalated: { access: { twoFactor: true }, twoFactor: { secret: 'test-two-factor-key' } },
    });
    source = nest.get(DataSource);
    await source.initialize();
    await source.synchronize();
    service = nest.get(TwoFactorService);
    agents = nest.get(AgentService);
    profiles = source.getRepository(AgentProfile);
    enrolments = source.getRepository(TwoFactor);
  });
  afterEach(() => source.destroy());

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
});
