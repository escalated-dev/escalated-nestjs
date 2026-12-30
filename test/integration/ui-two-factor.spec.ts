import { Controller, INestApplication, Post, Req } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import session from 'express-session';
import { Secret, TOTP } from 'otpauth';
import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { AgentProfile, Department, EscalatedSettings, TwoFactor } from '../../src/entities';
import { ApiTokenGuard } from '../../src/guards/api-token.guard';
import { AgentService } from '../../src/services/agent.service';
import { ApiTokenService } from '../../src/services/api-token.service';
import { TwoFactorService } from '../../src/services/two-factor.service';
import { bootEscalatedModule } from './boot-escalated-module';
import { bootUi } from './ui-harness';

jest.setTimeout(120000);

/**
 * ADR 2026-10-29-configurable-access-features: two-factor is an install-level
 * switch (`access.twoFactor` / ESCALATED_TWO_FACTOR). Off, the enrolment and
 * challenge routes answer 404 and nobody is challenged. On, a staff user with
 * a confirmed enrolment must pass `Auth/TwoFactorChallenge` in their session
 * before any admin or agent route, and admins can require everyone to enrol.
 */

/** The host's login: a new session, as passport and most login handlers do. */
@Controller('host')
class HostLoginController {
  @Post('login')
  async login(@Req() req: any) {
    await new Promise<void>((resolve, reject) =>
      req.session.regenerate((error: unknown) => (error ? reject(error) : resolve())),
    );
    req.session.signedIn = true;
    return { ok: true };
  }
}

const KEY = 'test-two-factor-key';

/** A browser: keeps cookies, signs in as a user through the host guard headers. */
class Browser {
  private cookies = new Map<string, string>();

  constructor(
    private readonly base: string,
    public user: number,
    public roles = 'agent',
  ) {}

  async request(path: string, init: { method?: string; body?: unknown; json?: boolean } = {}) {
    const headers: Record<string, string> = {
      'x-role': this.roles,
      'x-user': String(this.user),
      ...(init.json
        ? { accept: 'application/json' }
        : {
            'x-inertia': 'true',
            'x-requested-with': 'XMLHttpRequest',
            accept: 'text/html, application/xhtml+xml',
          }),
    };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    if (this.cookies.size) {
      headers.cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    }
    const res = await fetch(`${this.base}${path}`, {
      method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
      redirect: 'manual',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const at = pair.indexOf('=');
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (/max-age=0/i.test(line) || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  /** A page visit that must render: the page object. */
  async page(path: string) {
    const res = await this.request(path);
    if (res.status !== 200) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  }

  async login() {
    const res = await this.request('/host/login', { body: {}, json: true });
    expect(res.status).toBe(201);
  }
}

interface World {
  app: INestApplication;
  source: DataSource;
  base: string;
  service: TwoFactorService;
}

let nextUser = 900;

async function world(twoFactor: boolean, extra: Record<string, unknown> = {}): Promise<World> {
  const { app, source, base } = await bootUi(
    { access: { twoFactor }, twoFactor: { secret: KEY }, ...extra } as any,
    { controllers: [HostLoginController] },
    (nest) => nest.use(session({ secret: 'host-session', resave: false, saveUninitialized: true })),
  );
  return { app, source, base, service: app.get(TwoFactorService) };
}

function code(secret: string, offsetSteps = 0): string {
  return new TOTP({ secret: Secret.fromBase32(secret), digits: 6, period: 30 }).generate({
    timestamp: Date.now() + offsetSteps * 30_000,
  });
}

/** A confirmed enrolment, made through the service; returns the secret and recovery codes. */
async function enrol(w: World, userId: number) {
  const setup = await w.service.setup(userId, `user${userId}@example.com`);
  const secret = new URL(setup.qr_uri).searchParams.get('secret')!;
  expect(await w.service.confirm(userId, code(secret))).not.toBeNull();
  // Let the tests use the current step again.
  await w.source.getRepository(TwoFactor).update({ userId }, { lastUsedStep: null });
  return { secret, recovery: setup.recovery_codes };
}

function staff(w: World, roles = 'agent') {
  return new Browser(w.base, (nextUser += 1), roles);
}

describe('two-factor switched off (the default)', () => {
  let w: World;
  beforeAll(async () => {
    w = await world(false);
  });
  afterAll(async () => {
    await w?.app.close();
  });

  it('is off without configuration', async () => {
    const { accessFeatureEnabled } = await import('../../src/access/access-features');
    expect(accessFeatureEnabled({}, 'two_factor')).toBe(false);
  });

  it('does not challenge an enrolled user and hides the two-factor routes (404)', async () => {
    const user = staff(w, 'agent,admin');
    await enrol(w, user.user);

    expect((await user.request('/escalated/agent')).status).toBe(200);
    expect((await user.request('/escalated/admin/departments')).status).toBe(200);
    expect((await user.request('/escalated/admin/settings/two-factor')).status).toBe(404);
    expect(
      (await user.request('/escalated/admin/settings/two-factor/setup', { body: {} })).status,
    ).toBe(404);
    expect((await user.request('/escalated/two-factor/challenge')).status).toBe(404);
    expect(
      (await user.request('/escalated/two-factor/challenge', { body: { code: 'abcdef' } })).status,
    ).toBe(404);
  });

  it('shares the switch off, and ignores the requirement', async () => {
    const user = staff(w);
    await w.source
      .getRepository(EscalatedSettings)
      .save({ key: 'two_factor_required', value: 'true', type: 'boolean' } as any);
    const props = (await user.page('/escalated/agent')).props;
    expect(props.escalated.features.two_factor).toBe(false);
    expect(props.escalated.two_factor_required).toBe(false);
    await w.source.getRepository(EscalatedSettings).delete({ key: 'two_factor_required' } as any);
  });

  it('does not offer the two-factor requirement setting', async () => {
    const admin = staff(w, 'agent,admin');
    const page = await admin.page('/escalated/admin/settings');
    expect(page.props.supported_settings).not.toContain('two_factor_required');
  });

  it('cannot be turned on from the settings store', async () => {
    const admin = staff(w, 'agent,admin');
    const saved = await fetch(`${w.base}/escalated/admin/settings`, {
      method: 'PUT',
      headers: {
        'x-role': 'agent,admin',
        'x-user': String(admin.user),
        'content-type': 'application/json',
      },
      body: JSON.stringify([
        { key: 'two_factor', value: 'true' },
        { key: 'access.two_factor', value: 'true' },
        { key: 'ESCALATED_TWO_FACTOR', value: 'true' },
      ]),
    });
    expect(saved.status).toBe(200);
    expect((await admin.request('/escalated/admin/settings/two-factor')).status).toBe(404);
  });
});

describe('two-factor switched on', () => {
  let w: World;
  beforeAll(async () => {
    w = await world(true);
  });
  afterAll(async () => {
    await w?.app.close();
  });

  it('shares the switch on', async () => {
    const props = (await staff(w).page('/escalated/agent')).props;
    expect(props.escalated.features.two_factor).toBe(true);
    expect(props.escalated.two_factor_required).toBe(false);
  });

  it('sends an enrolled user to the challenge from agent and admin pages', async () => {
    const user = staff(w, 'agent,admin');
    await enrol(w, user.user);

    for (const path of ['/escalated/agent', '/escalated/admin/departments']) {
      const res = await user.request(path);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/escalated/two-factor/challenge');
    }
    const json = await user.request('/escalated/agent/tickets', { json: true });
    expect(json.status).toBe(403);
    expect(await json.json()).toMatchObject({ two_factor_required: true });
  });

  it('renders the shared challenge page with the action to post to', async () => {
    const user = staff(w);
    await enrol(w, user.user);
    const page = await user.page('/escalated/two-factor/challenge');
    expect(page.component).toBe('Escalated/Auth/TwoFactorChallenge');
    expect(page.props.action).toBe(`${w.base}/escalated/two-factor/challenge`);
    expect(page.props.error).toBe('');
  });

  it('accepts a valid code and returns to the page asked for', async () => {
    const user = staff(w);
    const { secret } = await enrol(w, user.user);

    const asked = await user.request('/escalated/agent/tickets?status=open');
    expect(asked.headers.get('location')).toBe('/escalated/two-factor/challenge');

    const res = await user.request('/escalated/two-factor/challenge', {
      body: { code: code(secret) },
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/escalated/agent/tickets?status=open');
    expect((await user.request('/escalated/agent/tickets?status=open')).status).toBe(200);
  });

  it('refuses a wrong code with a code error', async () => {
    const user = staff(w);
    const { secret } = await enrol(w, user.user);
    const valid = [-2, -1, 0, 1, 2].map((offset) => code(secret, offset));
    const wrong = ['111111', '222222', '333333', '444444', '555555', '666666'].find(
      (candidate) => !valid.includes(candidate),
    );

    const res = await user.request('/escalated/two-factor/challenge', {
      body: { code: wrong },
      json: true,
    });
    expect(res.status).toBe(422);
    expect((await res.json()).errors).toEqual({ code: 'That code is not valid.' });
    expect((await user.request('/escalated/agent')).status).toBe(302);
  });

  it('refuses a code that was already used, after a new login', async () => {
    const user = staff(w);
    const { secret } = await enrol(w, user.user);
    const once = code(secret);

    expect(
      (await user.request('/escalated/two-factor/challenge', { body: { code: once } })).status,
    ).toBe(303);
    await user.login();
    const again = await user.request('/escalated/two-factor/challenge', {
      body: { code: once },
      json: true,
    });
    expect(again.status).toBe(422);
    expect((await again.json()).errors).toHaveProperty('code');
  });

  it('accepts a recovery code once', async () => {
    const user = staff(w);
    const { recovery } = await enrol(w, user.user);

    const res = await user.request('/escalated/two-factor/challenge', {
      body: { recovery_code: recovery[0].toLowerCase() },
    });
    expect(res.status).toBe(303);
    expect((await user.request('/escalated/agent')).status).toBe(200);

    await user.login();
    const again = await user.request('/escalated/two-factor/challenge', {
      body: { recovery_code: recovery[0] },
      json: true,
    });
    expect(again.status).toBe(422);
    expect((await again.json()).errors).toHaveProperty('recovery_code');

    const enrolment = await w.source
      .getRepository(TwoFactor)
      .findOneByOrFail({ userId: user.user });
    expect(w.service.recoveryCodes(enrolment)).toEqual(recovery.slice(1));
  });

  it('refuses a recovery code when the enrolment read has changed or gone', async () => {
    const user = staff(w);
    const { recovery } = await enrol(w, user.user);
    const [first, second, third] = await Promise.all(
      [1, 2, 3].map(async () => (await w.service.confirmedFor(user.user))!),
    );

    expect(await w.service.useRecoveryCode(first, recovery[0])).toBe(true);
    expect(await w.service.useRecoveryCode(second, recovery[0])).toBe(false);
    const stored = (await w.service.confirmedFor(user.user))!;
    expect(w.service.recoveryCodes(stored)).toEqual(recovery.slice(1));

    await w.service.disable(user.user);
    expect(await w.service.useRecoveryCode(stored, recovery[1])).toBe(false);
    expect(await w.service.useRecoveryCode(third, recovery[1])).toBe(false);
  });

  it('accepts two different recovery codes at the same moment, and one code once', async () => {
    const user = staff(w);
    const { recovery } = await enrol(w, user.user);
    const [one, two, shared] = await Promise.all(
      [1, 2, 3].map(async () => (await w.service.confirmedFor(user.user))!),
    );
    expect(
      await Promise.all([
        w.service.useRecoveryCode(one, recovery[0]),
        w.service.useRecoveryCode(two, recovery[1]),
      ]),
    ).toEqual([true, true]);
    const same = await Promise.all(
      [1, 2, 3].map(() => w.service.useRecoveryCode(shared, recovery[2])),
    );
    expect(same.filter(Boolean)).toHaveLength(1);
    const stored = (await w.service.confirmedFor(user.user))!;
    expect(w.service.recoveryCodes(stored)).toEqual(recovery.slice(3));
  });

  it('moves an enrolment from the agent profile once, and starts one setup, for overlapping requests', async () => {
    const user = staff(w);
    await w.source.getRepository(AgentProfile).save({
      userId: user.user,
      twoFactorEnabled: true,
      twoFactorSecret: new Secret({ size: 20 }).base32,
    } as any);
    const moved = await Promise.all([1, 2, 3].map(() => w.service.confirmedFor(user.user)));
    expect(new Set(moved.map((enrolment) => enrolment?.id)).size).toBe(1);

    const other = staff(w);
    const setups = await Promise.allSettled(
      [1, 2].map(() => w.service.setup(other.user, 'user@example.com')),
    );
    const shown = setups.flatMap((setup) => (setup.status === 'fulfilled' ? [setup.value] : []));
    const refused = setups.flatMap((setup) => (setup.status === 'rejected' ? [setup.reason] : []));
    expect(shown.length).toBeGreaterThan(0);
    refused.forEach((reason) => expect(reason.getStatus()).toBe(409));
    // On a slower database one may start after the other, and replace it.
    const kept = w.service.recoveryCodes((await w.service.pendingFor(other.user))!);
    expect(shown.map((setup) => setup.recovery_codes)).toContainEqual(kept);
    expect(await w.source.getRepository(TwoFactor).countBy({ userId: other.user })).toBe(1);
  });

  it('clears the agent profile when moving the enrolment was interrupted', async () => {
    const profiles = w.source.getRepository(AgentProfile);
    const legacy = (user: number) =>
      profiles.save({
        userId: user,
        twoFactorEnabled: true,
        twoFactorSecret: new Secret({ size: 20 }).base32,
        twoFactorRecoveryCodes: ['OLD1-OLD2'],
      } as any);
    const cleared = async (user: number) =>
      expect(await profiles.findOneByOrFail({ userId: user })).toMatchObject({
        twoFactorEnabled: false,
        twoFactorSecret: null,
        twoFactorRecoveryCodes: null,
      });

    const { user } = staff(w);
    await legacy(user);
    const store = (w.service as any).storeWhileEnabled.bind(w.service);
    const failing = jest
      .spyOn(w.service as any, 'storeWhileEnabled')
      .mockImplementationOnce(async (...args) => {
        await store(...args);
        throw new Error('after the insert');
      });
    try {
      expect(await w.service.confirmedFor(user)).not.toBeNull();
    } finally {
      failing.mockRestore();
    }
    await cleared(user);

    // Stored, but never cleared: done at the next sign-in, with either kind of code.
    for (const recover of [true, false]) {
      const { user: other } = staff(w);
      const { secret, recovery } = await enrol(w, other);
      await legacy(other);
      const enrolment = (await w.service.confirmedFor(other))!;
      expect(
        recover
          ? await w.service.useRecoveryCode(enrolment, recovery[0])
          : await w.service.verifyAndConsume(enrolment, code(secret, 1)),
      ).toBe(true);
      await cleared(other);
    }
  });

  describe('moving an enrolment while other requests change it', () => {
    let enrolments: Repository<TwoFactor>;
    let profiles: Repository<AgentProfile>;
    beforeAll(() => {
      enrolments = w.app.get(getRepositoryToken(TwoFactor));
      profiles = w.app.get(getRepositoryToken(AgentProfile));
    });
    afterEach(() => jest.restoreAllMocks());

    async function legacy() {
      const { user } = staff(w);
      const secret = new Secret({ size: 20 }).base32;
      await profiles.save({
        userId: user,
        twoFactorEnabled: true,
        twoFactorSecret: secret,
        twoFactorRecoveryCodes: ['OLD1-OLD2', 'OLD3-OLD4'],
      } as any);
      return { user, secret };
    }

    /** Runs `other` once, just before the next call of `method`. */
    function before(repository: Repository<any>, method: 'save' | 'update', other: () => unknown) {
      const original = (repository[method] as any).bind(repository);
      jest.spyOn(repository, method).mockImplementationOnce(async (...args: any[]) => {
        await other();
        return original(...args);
      });
    }

    /** Runs `other` once, before the next request stores the enrolment it read on the profile. */
    function beforeStoring(other: () => unknown) {
      const service = w.service as any;
      const store = service.storeWhileEnabled.bind(service);
      jest.spyOn(service, 'storeWhileEnabled').mockImplementationOnce(async (...args) => {
        await other();
        return store(...args);
      });
    }

    it('does not bring back an enrolment that was moved and removed meanwhile', async () => {
      const { user } = await legacy();
      beforeStoring(async () => {
        const moved = (await w.service.confirmedFor(user))!;
        expect(await w.service.useRecoveryCode(moved, 'OLD1-OLD2')).toBe(true);
        await w.service.reset(user);
        // Were it stored again now, the used code would pass once more, and keep it.
        before(profiles, 'update', async () => {
          const again = await w.service.confirmedFor(user);
          if (again) await w.service.useRecoveryCode(again, 'OLD1-OLD2');
        });
      });
      expect(await w.service.confirmedFor(user)).toBeNull();
      expect(await enrolments.countBy({ userId: user })).toBe(0);
    });

    it('keeps the enrolment when a second request finds it already moved', async () => {
      const { user } = await legacy();
      let first: TwoFactor | null = null;
      beforeStoring(async () => {
        first = await w.service.confirmedFor(user);
      });
      expect((await w.service.confirmedFor(user))?.id).toBe(first!.id);
      expect(await enrolments.countBy({ userId: user })).toBe(1);
      expect((await profiles.findOneByOrFail({ userId: user })).twoFactorSecret).toBeNull();
    });

    it.each([true, false].flatMap((fails) => [1, 2, 3, 4].map((read) => [read, fails] as const)))(
      'finds an enrolment moved after read %i of another request (its own insert fails: %s)',
      async (read, fails) => {
        const { user } = await legacy();
        const service = w.service as any;
        const stored = service.stored.bind(service);
        const store = service.storeWhileEnabled.bind(service);
        let reads = 0;
        let moving = false;
        jest.spyOn(service, 'stored').mockImplementation(async (...args: any[]) => {
          const found = await stored(...args);
          if (!moving && (reads += 1) === read) {
            moving = true;
            expect(await w.service.confirmedFor(user)).not.toBeNull();
            moving = false;
          }
          return found;
        });
        jest.spyOn(service, 'storeWhileEnabled').mockImplementation(async (...args) => {
          if (fails && !moving) throw new Error('connection lost');
          return store(...args);
        });
        expect(await w.service.confirmedFor(user)).not.toBeNull();
      },
    );

    it('fails while the enrolment on the profile cannot be stored', async () => {
      const { user } = await legacy();
      jest
        .spyOn(w.service as any, 'storeWhileEnabled')
        .mockRejectedValue(new Error('connection lost'));
      await expect(w.service.confirmedFor(user)).rejects.toThrow('connection lost');
    });

    it('does not store the credentials read for a user the profile was given to since', async () => {
      const { user, secret } = await legacy();
      const { user: next } = staff(w);
      const theirs = new Secret({ size: 20 }).base32;
      beforeStoring(() =>
        profiles.update({ userId: user }, { userId: next, twoFactorSecret: theirs }),
      );
      expect(await w.service.confirmedFor(user)).toBeNull();
      expect(await enrolments.countBy({ userId: next })).toBe(0);
      const moved = (await w.service.confirmedFor(next))!;
      expect(w.service.acceptedStep(moved, code(secret))).toBeNull();
      expect(w.service.acceptedStep(moved, code(theirs))).not.toBeNull();
    });

    it('leaves the enrolment with its user when the profile is given to another one', async () => {
      const agents = w.app.get(AgentService);
      const give = async (user: number, data: object = {}) => {
        const { user: next } = staff(w);
        const { id } = await profiles.findOneByOrFail({ userId: user });
        await agents.update(id, { userId: next, ...data });
        return { next, profile: await profiles.findOneByOrFail({ id }) };
      };
      const none = {
        twoFactorEnabled: false,
        twoFactorSecret: null,
        twoFactorRecoveryCodes: null,
      };

      const { user, secret } = await legacy();
      const { next, profile } = await give(user, { twoFactorEnabled: true });
      expect(profile).toMatchObject({ userId: next, ...none });
      expect(await w.service.confirmedFor(next)).toBeNull();
      const kept = (await w.service.confirmedFor(user))!;
      expect(w.service.acceptedStep(kept, code(secret))).not.toBeNull();

      // Also while another request has stored the enrolment, but not cleared the profile yet.
      const { user: moving } = await legacy();
      let given: Awaited<ReturnType<typeof give>>;
      before(profiles, 'update', async () => {
        given = await give(moving);
      });
      expect(await w.service.confirmedFor(moving)).not.toBeNull();
      expect(given!.profile).toMatchObject(none);
      expect(await w.service.confirmedFor(given!.next)).toBeNull();
    });

    it('takes no credentials for the profile, and no existing one to create', async () => {
      const admin = staff(w, 'admin');
      const theirs = {
        twoFactorEnabled: true,
        twoFactorSecret: new Secret({ size: 20 }).base32,
        twoFactorRecoveryCodes: ['NEW1-NEW2'],
      };
      const send = (method: string, path: string, body: object) =>
        admin.request(`/escalated/admin/agents${path}`, { method, body, json: true });
      const { user: created } = staff(w);
      expect((await send('POST', '', { userId: created, ...theirs })).status).toBe(201);
      const { id, ...made } = await profiles.findOneByOrFail({ userId: created });
      expect(made).toMatchObject({ twoFactorEnabled: false, twoFactorSecret: null });
      for (const body of [theirs, { displayName: 'New name', ...theirs }]) {
        expect((await send('PUT', `/${id}`, body)).status).toBe(200);
      }
      expect(await profiles.findOneByOrFail({ id })).toMatchObject({
        displayName: 'New name',
        twoFactorEnabled: false,
        twoFactorSecret: null,
        twoFactorRecoveryCodes: null,
      });

      const { user, secret } = await legacy();
      const kept = await profiles.findOneByOrFail({ userId: user });
      const { user: next } = staff(w);
      expect((await send('POST', '', { id: kept.id, userId: next })).status).toBe(201);
      expect((await profiles.findOneByOrFail({ userId: next })).id).not.toBe(kept.id);
      // Nor is an enrolment switched off this way.
      expect((await send('PUT', `/${kept.id}`, { twoFactorEnabled: false })).status).toBe(200);
      expect(await profiles.findOneByOrFail({ id: kept.id })).toMatchObject({
        userId: user,
        twoFactorEnabled: true,
        twoFactorSecret: secret,
      });
    });

    it('creates a profile without changing one stored at the same moment', async () => {
      const agents = w.app.get(AgentService);
      const { user: other } = staff(w);
      const { user } = staff(w);
      const last = await profiles.save({ userId: staff(w).user } as any);
      const id = last.id + 100_000;
      before(profiles, 'save', async () => {
        const stored = await profiles.save({ userId: other } as any);
        await profiles.update(stored.id, { id });
      });
      const department = await w.source
        .getRepository(Department)
        .save({ name: `Team ${user}`, slug: `team-${user}` } as any);
      const made = await agents.create({ id, userId: user, departments: [department] });
      expect(made).toMatchObject({ userId: user, isActive: true, chatStatus: 'offline' });
      expect(made.departments.map((each) => each.id)).toEqual([department.id]);
      expect(await profiles.findOneByOrFail({ id })).toMatchObject({ userId: other });

      await expect(agents.create({ userId: user })).rejects.toMatchObject({ status: 409 });
      expect(await profiles.countBy({ userId: user })).toBe(1);

      // The same department twice is refused too, but not because of a profile.
      const { user: third } = staff(w);
      const twice = [department, { id: String(department.id) }] as any;
      const refused = await agents.create({ userId: third, departments: twice }).catch((e) => e);
      expect(refused).toBeInstanceOf(QueryFailedError);
      expect(await profiles.countBy({ userId: third })).toBe(0);
    });

    it('writes to the profile only while something is left there', async () => {
      const { user, secret } = await legacy();
      const writes = jest.spyOn(profiles, 'update');
      const enrolment = (await w.service.confirmedFor(user))!;
      expect(writes).toHaveBeenCalledTimes(1);
      expect(await w.service.verifyAndConsume(enrolment, code(secret))).toBe(true);
      expect(await w.service.useRecoveryCode(enrolment, 'OLD1-OLD2')).toBe(true);
      await w.service.disableOwn(user, () => undefined);
      await w.service.reset(user);
      expect(writes).toHaveBeenCalledTimes(1);

      // An unfinished setup of an earlier version.
      for (const remove of ['disableOwn', 'reset'] as const) {
        writes.mockClear();
        await profiles.save({
          ...(await profiles.findOneByOrFail({ userId: user })),
          twoFactorSecret: secret,
        });
        await w.service[remove](user, () => undefined);
        expect(writes).toHaveBeenCalledTimes(1);
        expect((await profiles.findOneByOrFail({ userId: user })).twoFactorSecret).toBeNull();
      }
    });

    it('changes nothing for the next user when the previous one is sent', async () => {
      const { user } = staff(w);
      const { user: next } = staff(w);
      const { id } = await profiles.save({ userId: user } as any);
      before(profiles, 'update', () => profiles.update(id, { userId: next }));
      const agents = w.app.get(AgentService);
      const change = { userId: user, displayName: 'New name', roleId: 7 };
      await expect(agents.update(id, change)).rejects.toMatchObject({ status: 409 });
      const theirs = { userId: next, displayName: null, roleId: null };
      expect(await profiles.findOneByOrFail({ id })).toMatchObject(theirs);

      // Without a user the profile is meant, whoever has it.
      expect(await agents.update(id, { displayName: 'Desk 1' })).toMatchObject({ userId: next });
      // MySQL can count only the rows whose values changed.
      jest.spyOn(profiles, 'update').mockResolvedValueOnce({ affected: 0 } as any);
      const same = { userId: next, displayName: 'Desk 1' };
      expect(await agents.update(id, same)).toMatchObject(same);
    });

    it('does not answer with the next profile owner when there is nothing to change', async () => {
      const { user } = staff(w);
      const { user: next } = staff(w);
      const { id } = await profiles.save({ userId: user } as any);
      const agents = w.app.get(AgentService) as any;
      expect(await agents.update(id, { userId: user })).toMatchObject({ id, userId: user });
      const read = agents.legacyTwoFactor.bind(agents);
      jest.spyOn(agents, 'legacyTwoFactor').mockImplementationOnce(async (profile) => {
        const found = await read(profile);
        await profiles.update(id, { userId: next });
        return found;
      });
      await expect(agents.update(id, { userId: user })).rejects.toMatchObject({ status: 409 });

      // Also when it is given away after the last write.
      const current = agents.current.bind(agents);
      jest.spyOn(agents, 'current').mockImplementationOnce(async (...args) => {
        await profiles.update(id, { userId: user });
        return current(...args);
      });
      const change = { userId: next, displayName: 'New name' };
      await expect(agents.update(id, change)).rejects.toMatchObject({ status: 409 });
    });

    it('changes nothing when an empty user is sent', async () => {
      const { user } = await legacy();
      const before = await profiles.findOneByOrFail({ userId: user });
      for (const userId of ['', null] as any[]) {
        const update = w.app
          .get(AgentService)
          .update(before.id, { userId, displayName: 'New name' });
        await expect(update).rejects.toMatchObject({ status: 400 });
      }
      expect(await profiles.findOneByOrFail({ id: before.id })).toEqual(before);
    });

    it('keeps old two-factor data when the same user is sent with a leading zero', async () => {
      const { user, secret } = await legacy();
      const { id } = await profiles.findOneByOrFail({ userId: user });
      await w.app.get(AgentService).update(id, { userId: `0${user}`, displayName: 'New name' });
      expect(await profiles.findOneByOrFail({ id })).toMatchObject({
        userId: user,
        displayName: 'New name',
        twoFactorEnabled: true,
        twoFactorSecret: secret,
      });
    });

    it('never gives the next user a role meant for the previous one', async () => {
      const agents = w.app.get(AgentService);
      const pause = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 4));
      for (let round = 0; round < 200; round += 1) {
        const { user } = staff(w);
        const { user: next } = staff(w);
        const { id } = await profiles.save({ userId: user } as any);
        const [role, given] = await Promise.allSettled([
          pause().then(() => agents.update(id, { userId: user, roleId: 7 })),
          pause().then(() => agents.update(id, { userId: next, roleId: null as any })),
        ]);
        expect(given.status).toBe('fulfilled');
        // Sent after the hand-over, it takes the profile back.
        if (role.status === 'rejected') expect(role.reason.getStatus()).toBe(409);
        const now = await profiles.findOneByOrFail({ id });
        if (now.userId === next) expect(now.roleId).toBeNull();
      }
    });

    it('clears the profile of the user the enrolment is stored for, not of the one passed in', async () => {
      const { user: other } = await legacy();
      const { user, secret } = await legacy();
      const enrolment = (await w.service.confirmedFor(user))!;
      const rows = async () => [
        await enrolments.findOneByOrFail({ userId: user }),
        await profiles.findOneByOrFail({ userId: other }),
      ];
      const stored = await rows();
      const nobody = { ...enrolment, userId: undefined } as any;
      await expect(w.service.verifyAndConsume(nobody, code(secret))).rejects.toThrow('is missing');
      await expect(w.service.useRecoveryCode(nobody, 'OLD1-OLD2')).rejects.toThrow('is missing');
      expect(await rows()).toEqual(stored);

      const left = { twoFactorEnabled: true, twoFactorSecret: secret };
      await profiles.update({ userId: user }, left);
      const mixed = { ...enrolment, userId: other } as TwoFactor;
      expect(await w.service.verifyAndConsume(mixed, code(secret))).toBe(true);
      expect((await rows())[1]).toEqual(stored[1]);
      expect((await profiles.findOneByOrFail({ userId: user })).twoFactorSecret).toBeNull();
    });

    it('does not give a profile away that another request has just given away', async () => {
      const { user } = staff(w);
      const { id } = await profiles.save({ userId: user } as any);
      const { user: first } = staff(w);
      const { user: second } = staff(w);
      const theirs = { twoFactorEnabled: true, twoFactorSecret: new Secret({ size: 20 }).base32 };
      before(profiles, 'update', () => profiles.update(id, { userId: first, ...theirs }));
      await expect(w.app.get(AgentService).update(id, { userId: second })).rejects.toMatchObject({
        status: 409,
      });
      expect(await profiles.findOneByOrFail({ id })).toMatchObject({ userId: first, ...theirs });
    });

    it('does not give a profile away while the enrolment on it cannot be moved', async () => {
      const { user, secret } = await legacy();
      const { id } = await profiles.findOneByOrFail({ userId: user });
      jest
        .spyOn(w.service as any, 'storeWhileEnabled')
        .mockRejectedValue(new Error('connection lost'));
      await expect(w.app.get(AgentService).update(id, { userId: staff(w).user })).rejects.toThrow(
        'connection lost',
      );
      expect(await profiles.findOneByOrFail({ id })).toMatchObject({
        userId: user,
        twoFactorEnabled: true,
        twoFactorSecret: secret,
      });
    });

    it('never lets a request in while an enrolment is moved, even when inserts fail', async () => {
      const service = w.service as any;
      const store = service.storeWhileEnabled.bind(service);
      let inserts = 0;
      jest.spyOn(service, 'storeWhileEnabled').mockImplementation(async (...args) => {
        if ((inserts += 1) % 2) throw new Error('connection lost');
        return store(...args);
      });
      const pause = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 4));
      for (let round = 0; round < 200; round += 1) {
        const { user } = await legacy();
        const answers = await Promise.allSettled(
          [1, 2, 3, 4].map(async () => {
            await pause();
            return w.service.confirmedFor(user);
          }),
        );
        for (const answer of answers) {
          if (answer.status === 'fulfilled') expect(answer.value).not.toBeNull();
          else expect(answer.reason.message).toBe('connection lost');
        }
      }
    }, 60_000);

    it.each(['reset', 'disableOwn'] as const)(
      'has no enrolment after %s, whatever happens at the same moment',
      async (removal) => {
        const pause = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 4));
        const signIn = async (user: number) => {
          await pause();
          const enrolment = await w.service.confirmedFor(user);
          if (enrolment) await w.service.useRecoveryCode(enrolment, 'OLD1-OLD2');
        };
        const remove = async (user: number) => {
          await pause();
          if (removal === 'reset') return w.service.reset(user);
          return w.service.disableOwn(user, () => undefined);
        };
        let removed = 0;
        for (let round = 0; round < 200; round += 1) {
          const { user } = await legacy();
          const [last, ...others] = await Promise.allSettled([
            remove(user),
            signIn(user),
            signIn(user),
            signIn(user),
          ]);
          expect(others.map((other) => other.status)).toEqual(Array(3).fill('fulfilled'));
          if (last.status === 'rejected') {
            expect(last.reason.getStatus()).toBe(409);
            continue;
          }
          removed += 1;
          expect(await enrolments.countBy({ userId: user })).toBe(0);
          expect(await w.service.confirmedFor(user)).toBeNull();
        }
        expect(removed).toBeGreaterThan(150);
      },
      60_000,
    );

    it('keeps the enrolment when a sign-in clears the profile first', async () => {
      for (const recover of [true, false]) {
        const { user, secret } = await legacy();
        before(profiles, 'update', async () => {
          const moved = (await w.service.confirmedFor(user))!;
          expect(
            recover
              ? await w.service.useRecoveryCode(moved, 'OLD1-OLD2')
              : await w.service.verifyAndConsume(moved, code(secret)),
          ).toBe(true);
        });
        expect(await w.service.confirmedFor(user)).not.toBeNull();
        const kept = (await w.service.confirmedFor(user))!;
        expect(w.service.recoveryCodes(kept)).toHaveLength(recover ? 1 : 2);
      }
    });

    it('leaves the setup of another request alone when its own insert fails', async () => {
      const { user } = staff(w);
      let shown: TwoFactor;
      before(enrolments, 'save', async () => {
        await w.service.setup(user, 'user@example.com');
        shown = await enrolments.findOneByOrFail({ userId: user });
        throw new Error('connection lost');
      });
      await expect(w.service.setup(user, 'user@example.com')).rejects.toThrow('connection lost');
      expect(await enrolments.findOneByOrFail({ userId: user })).toEqual(shown!);
    });

    it('keeps a setup stored after another one looked for a confirmed enrolment', async () => {
      const { user } = staff(w);
      const confirmedFor = w.service.confirmedFor.bind(w.service);
      for (const older of [false, true]) {
        if (older) await w.service.setup(user, 'user@example.com');
        let shown: string[] = [];
        jest.spyOn(w.service, 'confirmedFor').mockImplementationOnce(async (id) => {
          const none = await confirmedFor(id);
          shown = (await w.service.setup(user, 'user@example.com')).recovery_codes;
          return none;
        });
        await expect(w.service.setup(user, 'user@example.com')).rejects.toMatchObject({
          status: 409,
        });
        const kept = (await w.service.pendingFor(user))!;
        expect(w.service.recoveryCodes(kept)).toEqual(shown);
      }
    });

    it('shows a stored setup when it cannot be read again', async () => {
      const { user } = staff(w);
      const save = Repository.prototype.save as any;
      let read: jest.SpyInstance | undefined;
      const spy = jest.spyOn(Repository.prototype, 'save').mockImplementationOnce(async function (
        this: Repository<any>,
        ...args: any[]
      ) {
        const saved = await save.apply(this, args);
        read = jest
          .spyOn(Repository.prototype, 'findOne')
          .mockRejectedValueOnce(new Error('connection lost'));
        return saved;
      } as any);
      let shown: string[];
      try {
        shown = (await w.service.setup(user, 'user@example.com')).recovery_codes;
      } finally {
        spy.mockRestore();
        read?.mockRestore();
      }
      const kept = (await w.service.pendingFor(user))!;
      expect(w.service.recoveryCodes(kept)).toEqual(shown);
    });

    it('refuses a setup that was replaced before its save returned', async () => {
      const { user } = staff(w);
      let shown: string[] = [];
      const save = Repository.prototype.save as any;
      const spy = jest.spyOn(Repository.prototype, 'save').mockImplementationOnce(async function (
        this: Repository<any>,
        ...args: any[]
      ) {
        const saved = await save.apply(this, args);
        shown = (await w.service.setup(user, 'user@example.com')).recovery_codes;
        return saved;
      } as any);
      try {
        await expect(w.service.setup(user, 'user@example.com')).rejects.toMatchObject({
          status: 409,
        });
      } finally {
        spy.mockRestore();
      }
      const kept = (await w.service.pendingFor(user))!;
      expect(w.service.recoveryCodes(kept)).toEqual(shown);
    });

    it('keeps the setup that was stored first, and asks the other to try again', async () => {
      const browser = staff(w);
      const post = (json: boolean) =>
        browser.request('/escalated/admin/settings/two-factor/setup', { body: {}, json });
      for (const json of [true, false]) {
        let shown: string[] = [];
        before(enrolments, 'save', async () => {
          shown = (await w.service.setup(browser.user, 'user@example.com')).recovery_codes;
        });
        const res = await post(json);
        expect(res.status).toBe(json ? 409 : 303);
        const message = json
          ? (await res.json()).message
          : (await browser.page('/escalated/admin/settings/two-factor')).props.flash.error;
        expect(message).toBe(
          'Another two-factor setup was started at the same moment. Please try again.',
        );
        const kept = (await w.service.pendingFor(browser.user))!;
        expect(w.service.recoveryCodes(kept)).toEqual(shown);
      }
      // One after the other, the newer one replaces it.
      const { recovery_codes } = await (await post(true)).json();
      const pending = (await w.service.pendingFor(browser.user))!;
      expect(w.service.recoveryCodes(pending)).toEqual(recovery_codes);
    });
  });

  it('uses up the code only when a setup is confirmed', async () => {
    const { user } = staff(w);
    const enrolments = w.app.get<Repository<TwoFactor>>(getRepositoryToken(TwoFactor));
    const setup = await w.service.setup(user, 'user@example.com');
    const secret = new URL(setup.qr_uri).searchParams.get('secret')!;
    const [once, next] = [code(secret), code(secret, 1)];
    const pending = (await w.service.pendingFor(user))!;

    const update = jest.spyOn(enrolments, 'update');
    update.mockImplementation(async (_where, values: any) => {
      if ('confirmedAt' in values) throw new Error('not written');
      return Repository.prototype.update.call(enrolments, _where, values);
    });
    try {
      await expect(w.service.confirm(user, once)).rejects.toThrow('not written');
    } finally {
      update.mockRestore();
    }
    expect((await w.service.pendingFor(user))!.lastUsedStep).toBeNull();
    expect(await w.service.confirm(user, once)).not.toBeNull();

    // Read before the first confirmation.
    const { lastUsedStep } = (await w.service.confirmedFor(user))!;
    const read = jest.spyOn(w.service, 'pendingFor').mockResolvedValueOnce(pending);
    try {
      expect(await w.service.confirm(user, next)).toBeNull();
    } finally {
      read.mockRestore();
    }
    expect((await w.service.confirmedFor(user))!.lastUsedStep).toBe(lastUsedStep);
  });

  it('never sends a secret or a code to the database unsealed', async () => {
    const { user } = staff(w);
    const legacySecret = new Secret({ size: 20 }).base32;
    await w.source.getRepository(AgentProfile).save({
      userId: user,
      twoFactorEnabled: true,
      twoFactorSecret: legacySecret,
      twoFactorRecoveryCodes: ['OLD1-OLD2', 'OLD3-OLD4'],
    } as any);
    const logger = w.source.logger;
    const sent: string[] = [];
    const record = (query: string, parameters?: unknown[]) =>
      sent.push(`${query} ${JSON.stringify(parameters ?? [])}`);
    (w.source as any).logger = { ...logger, logQuery: record, logQuerySlow: () => undefined };
    const plain = ['OLD1-OLD2', 'OLD3-OLD4', legacySecret];
    const refuse = () => {
      throw new Error('needs a code');
    };
    try {
      const moved = (await w.service.confirmedFor(user))!;
      expect(await w.service.useRecoveryCode(moved, 'OLD1-OLD2')).toBe(true);
      expect(await w.service.useRecoveryCode(moved, 'NONE-NONE')).toBe(false);
      const once = code(legacySecret);
      expect(await w.service.verifyAndConsume(moved, once)).toBe(true);
      await expect(w.service.disableOwn(user, refuse)).rejects.toThrow('needs a code');
      await w.service.disableOwn(user, () => undefined);
      const setup = await w.service.setup(user, 'user@example.com');
      const secret = new URL(setup.qr_uri).searchParams.get('secret')!;
      const first = code(secret);
      expect(await w.service.confirm(user, first)).not.toBeNull();
      await w.service.reset(user);
      plain.push('NONE-NONE', `"${once}"`, secret, `"${first}"`, ...setup.recovery_codes);
    } finally {
      (w.source as any).logger = logger;
    }
    expect(sent.length).toBeGreaterThan(10);
    for (const value of plain) {
      expect(sent.filter((query) => query.includes(value))).toEqual([]);
    }
  });

  it('leaves nothing behind when a setup fails, and does not try again', async () => {
    const { user } = staff(w);
    let inserts = 0;
    const failing = {
      afterInsert(event: any) {
        if (event.metadata.target !== TwoFactor) return;
        inserts += 1;
        throw new Error('after the insert');
      },
    };
    w.source.subscribers.push(failing);
    try {
      await expect(w.service.setup(user, 'user@example.com')).rejects.toThrow('after the insert');
    } finally {
      w.source.subscribers.splice(w.source.subscribers.indexOf(failing), 1);
    }
    expect(inserts).toBe(1);
    expect(await w.source.getRepository(TwoFactor).countBy({ userId: user })).toBe(0);

    const save = jest
      .spyOn(w.app.get<Repository<TwoFactor>>(getRepositoryToken(TwoFactor)), 'save')
      .mockRejectedValue(new Error('not stored'));
    try {
      await expect(w.service.setup(user, 'user@example.com')).rejects.toThrow('not stored');
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
    }
  });

  it('does not let a new setup replace an enrolment confirmed at that moment', async () => {
    const user = staff(w);
    await enrol(w, user.user);
    const before = await w.source.getRepository(TwoFactor).findOneBy({ userId: user.user });
    // As read just before it was confirmed.
    const read = jest.spyOn(w.service, 'confirmedFor').mockResolvedValueOnce(null);
    try {
      await expect(w.service.setup(user.user, 'user@example.com')).rejects.toThrow();
    } finally {
      read.mockRestore();
    }
    expect(await w.source.getRepository(TwoFactor).findOneBy({ userId: user.user })).toEqual(
      before,
    );
  });

  it('does not report a setup confirmed that a newer one has replaced', async () => {
    const user = staff(w);
    const setup = await w.service.setup(user.user, 'user@example.com');
    const once = code(new URL(setup.qr_uri).searchParams.get('secret')!);
    const pendingFor = w.service.pendingFor.bind(w.service);
    const spy = jest.spyOn(w.service, 'pendingFor').mockImplementationOnce(async (id) => {
      const read = await pendingFor(id);
      await w.service.setup(user.user, 'user@example.com');
      return read;
    });
    try {
      expect(await w.service.confirm(user.user, once)).toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(await w.service.pendingFor(user.user)).not.toBeNull();
  });

  it('throttles the verify route', async () => {
    const user = staff(w);
    await enrol(w, user.user);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await user.request('/escalated/two-factor/challenge', {
        body: { code: 'abcdef' },
        json: true,
      });
    }
    const res = await user.request('/escalated/two-factor/challenge', {
      body: { code: 'abcdef' },
      json: true,
    });
    expect(res.status).toBe(429);
  });

  it('challenges again after a new login', async () => {
    const user = staff(w);
    const { secret } = await enrol(w, user.user);
    await user.request('/escalated/two-factor/challenge', { body: { code: code(secret) } });
    expect((await user.request('/escalated/agent')).status).toBe(200);

    await user.login();
    const res = await user.request('/escalated/agent');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/escalated/two-factor/challenge');
  });

  it('does not pass a session for one user on to another', async () => {
    const first = staff(w);
    const { secret } = await enrol(w, first.user);
    await first.request('/escalated/two-factor/challenge', { body: { code: code(secret) } });
    expect((await first.request('/escalated/agent')).status).toBe(200);

    const second = (nextUser += 1);
    await enrol(w, second);
    first.user = second; // the same browser session, now another user
    expect((await first.request('/escalated/agent')).status).toBe(302);
  });

  it('does not let an unchallenged session switch two-factor off', async () => {
    const user = staff(w);
    await enrol(w, user.user);
    const res = await user.request('/escalated/admin/settings/two-factor/disable', { body: {} });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/escalated/two-factor/challenge');
    expect(await w.source.getRepository(TwoFactor).countBy({ userId: user.user })).toBe(1);
  });

  describe('switching it off', () => {
    const DISABLE = '/escalated/admin/settings/two-factor/disable';

    /** An enrolled user whose session has passed the challenge, with the last recovery code. */
    async function passed() {
      const user = staff(w);
      const { secret, recovery } = await enrol(w, user.user);
      const res = await user.request('/escalated/two-factor/challenge', {
        body: { recovery_code: recovery[7] },
      });
      expect(res.status).toBe(303);
      return { user, secret, recovery };
    }

    const enrolmentOf = (user: Browser) =>
      w.source.getRepository(TwoFactor).findOneBy({ userId: user.user });

    it('tells the page and API clients that a code is needed', async () => {
      const { user } = await passed();
      const path = '/escalated/admin/settings/two-factor';
      const page = await user.page(path);
      expect(page.props).toMatchObject({ enabled: true, disable_requires_code: true });
      expect(await (await user.request(path, { json: true })).json()).toEqual({
        enabled: true,
        pending: false,
        required: false,
        disable_requires_code: true,
      });
    });

    it.each([
      ['nothing', {}, 'code'],
      ['an empty code', { code: ' ' }, 'code'],
      ['a wrong code', { code: 'abcdef' }, 'code'],
      ['a wrong recovery code', { recovery_code: 'AAAA1111-BBBB2222' }, 'recovery_code'],
      ['a list', { code: ['123456'] }, 'code'],
      ['an object', { recovery_code: { a: 1 } }, 'code'],
    ])('refuses %s', async (_name, body, field) => {
      const { user, recovery } = await passed();

      const json = await user.request(DISABLE, { body, json: true });
      expect(json.status).toBe(422);
      expect(Object.keys((await json.json()).errors)).toEqual([field]);

      expect((await user.request(DISABLE, { body })).status).toBe(303);
      const page = await user.page('/escalated/admin/settings/two-factor');
      expect(Object.keys(page.props.errors)).toEqual([field]);
      expect(page.props.enabled).toBe(true);

      expect(w.service.recoveryCodes((await enrolmentOf(user))!)).toEqual(recovery.slice(0, 7));
    });

    it.each([true, false])('takes an authenticator code (JSON: %s)', async (json) => {
      const { user, secret } = await passed();
      const res = await user.request(DISABLE, { body: { code: code(secret) }, json });
      expect(res.status).toBe(json ? 200 : 303);
      if (json) expect(await res.json()).toEqual({ enabled: false });
      expect(await enrolmentOf(user)).toBeNull();
    });

    it('takes a recovery code', async () => {
      const { user, recovery } = await passed();
      const res = await user.request(DISABLE, { body: { recovery_code: recovery[0] } });
      expect(res.status).toBe(303);
      expect(await enrolmentOf(user)).toBeNull();
    });

    it('refuses a code that was already used', async () => {
      const { user, secret, recovery } = await passed();
      const once = code(secret);
      expect(await w.service.verifyAndConsume((await enrolmentOf(user))!, once)).toBe(true);

      for (const body of [{ code: once }, { recovery_code: recovery[7] }]) {
        expect((await user.request(DISABLE, { body, json: true })).status).toBe(422);
      }
      expect(await enrolmentOf(user)).not.toBeNull();
    });

    it('does not use up the code when the removal fails', async () => {
      const { user, recovery } = await passed();
      await w.source.query(
        "CREATE TRIGGER stop_delete BEFORE DELETE ON escalated_two_factor BEGIN SELECT RAISE(ABORT, 'stopped'); END",
      );
      try {
        const res = await user.request(DISABLE, {
          body: { recovery_code: recovery[0] },
          json: true,
        });
        expect(res.status).toBe(500);
      } finally {
        await w.source.query('DROP TRIGGER stop_delete');
      }
      expect(w.service.recoveryCodes((await enrolmentOf(user))!)).toEqual(recovery.slice(0, 7));
    });

    it('shares the attempt limit with the challenge', async () => {
      const { user, recovery } = await passed(); // the first attempt
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const res = await user.request(DISABLE, { body: { code: 'abcdef' }, json: true });
        expect(res.status).toBe(422);
      }
      for (const path of [DISABLE, '/escalated/two-factor/challenge']) {
        const res = await user.request(path, { body: { recovery_code: recovery[0] }, json: true });
        expect(res.status).toBe(429);
      }
      expect(await enrolmentOf(user)).not.toBeNull();
    });

    it('counts one attempt when the enrolment changes meanwhile', async () => {
      const { user, recovery } = await passed(); // the first attempt
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await user.request(DISABLE, { body: { code: 'abcdef' }, json: true });
      }
      const check = w.service.recoveryCodesWithout.bind(w.service);
      let calls = 0;
      const spy = jest.spyOn(w.service, 'recoveryCodesWithout').mockImplementation((...args) => {
        calls += 1;
        return check(...args);
      });
      const rows = w.source.getRepository(TwoFactor);
      const remove = Repository.prototype.delete;
      const race = jest
        .spyOn(Repository.prototype, 'delete')
        .mockImplementationOnce(async function (this: Repository<any>, criteria: any) {
          await rows.update(criteria.id, { lastUsedStep: 1 });
          return remove.call(this, criteria);
        });
      try {
        const res = await user.request(DISABLE, {
          body: { recovery_code: recovery[1] },
          json: true,
        });
        expect(res.status).toBe(200);
      } finally {
        race.mockRestore();
        spy.mockRestore();
      }
      expect(calls).toBe(2);
      expect(await enrolmentOf(user)).toBeNull();
    });

    it('needs a code for a setup confirmed after it was read', async () => {
      const user = staff(w);
      const setup = await w.service.setup(user.user, 'user@example.com');
      const secret = new URL(setup.qr_uri).searchParams.get('secret')!;
      const findOne = Repository.prototype.findOne;
      const read = jest.spyOn(Repository.prototype, 'findOne').mockImplementation(async function (
        this: Repository<any>,
        options: any,
      ) {
        const found = await findOne.call(this, options);
        if (found instanceof TwoFactor && !found.confirmedAt) {
          read.mockRestore();
          await w.source.getRepository(TwoFactor).update(found.id, { confirmedAt: new Date() });
        }
        return found;
      });
      try {
        const res = await user.request(DISABLE, { body: {}, json: true });
        expect(res.status).toBe(422);
        expect(Object.keys((await res.json()).errors)).toEqual(['code']);
      } finally {
        read.mockRestore();
      }
      expect((await enrolmentOf(user))?.confirmedAt).toBeInstanceOf(Date);

      await user.request('/escalated/two-factor/challenge', {
        body: { recovery_code: setup.recovery_codes[0] },
      });
      const res = await user.request(DISABLE, { body: { code: code(secret) }, json: true });
      expect(res.status).toBe(200);
      expect(await enrolmentOf(user)).toBeNull();
    });

    /** Resolves once `count` callers wait for it, so that they really overlap. */
    function meeting(count: number) {
      let open: () => void;
      const all = new Promise<void>((resolve) => (open = resolve));
      return () => {
        count -= 1;
        if (count <= 0) open();
        return all;
      };
    }

    const accept = (recovery: string) => (enrolment: TwoFactor) => {
      if (!w.service.recoveryCodesWithout(enrolment, recovery)) throw new Error('refused');
    };

    it('lets two overlapping requests with one code both end switched off', async () => {
      const { user, recovery } = await passed();
      const meet = meeting(2);
      await Promise.all(
        [1, 2].map(() =>
          w.service.disableOwn(user.user, async (enrolment) => {
            accept(recovery[0])(enrolment);
            await meet();
          }),
        ),
      );
      expect(await enrolmentOf(user)).toBeNull();

      const other = await passed();
      const once = code(other.secret);
      const statuses = await Promise.all(
        [1, 2].map(
          async () =>
            (await other.user.request(DISABLE, { body: { code: once }, json: true })).status,
        ),
      );
      expect(statuses).toEqual([200, 200]);
      expect(await enrolmentOf(other.user)).toBeNull();
    });

    it('leaves a setup started after another request removed the enrolment', async () => {
      const { user, recovery } = await passed();
      const replace = async (enrolment: TwoFactor) => {
        accept(recovery[0])(enrolment);
        await w.service.disable(user.user);
        await w.service.setup(user.user, 'user@example.com');
      };
      await expect(w.service.disableOwn(user.user, replace)).rejects.toThrow('has changed');
      expect((await enrolmentOf(user))?.confirmedAt).toBeNull();

      const other = await passed();
      await w.service.disableOwn(other.user.user, () => w.service.disable(other.user.user));
      expect(await enrolmentOf(other.user)).toBeNull();
    });

    it('leaves a setup started after the enrolment to remove was read', async () => {
      const { user, recovery } = await passed();
      const confirmedFor = w.service.confirmedFor.bind(w.service);
      const read = jest.spyOn(w.service, 'confirmedFor').mockImplementationOnce(async (id) => {
        const found = await confirmedFor(id);
        await w.service.disable(user.user);
        await w.service.setup(user.user, 'user@example.com');
        return found;
      });
      try {
        await expect(w.service.disableOwn(user.user, accept(recovery[0]))).rejects.toThrow(
          'has changed',
        );
      } finally {
        read.mockRestore();
      }
      expect((await enrolmentOf(user))?.confirmedAt).toBeNull();
    });

    it('refuses a code that a sign-in uses at the same moment', async () => {
      const { user, secret, recovery } = await passed();
      const once = code(secret);
      const copy = async () => (await enrolmentOf(user))!;
      const uses = [
        {
          signIn: async () => w.service.useRecoveryCode(await copy(), recovery[0]),
          check: accept(recovery[0]),
        },
        {
          signIn: async () => w.service.verifyAndConsume(await copy(), once),
          check: (enrolment: TwoFactor) => {
            if (w.service.acceptedStep(enrolment, once) === null) throw new Error('refused');
          },
        },
      ];
      for (const { signIn, check } of uses) {
        let first = true;
        await expect(
          w.service.disableOwn(user.user, async (enrolment) => {
            check(enrolment);
            if (first) expect(await signIn()).toBe(true);
            first = false;
          }),
        ).rejects.toThrow('refused');
        expect(await enrolmentOf(user)).not.toBeNull();
      }
    });

    it('asks for a code when a replica does not have the enrolment yet', async () => {
      const { user } = await passed();
      const legacy = staff(w);
      const profiles = w.app.get<Repository<AgentProfile>>(getRepositoryToken(AgentProfile));
      await profiles.save({
        userId: legacy.user,
        twoFactorEnabled: true,
        twoFactorSecret: new Secret({ size: 20 }).base32,
        twoFactorRecoveryCodes: ['OLD1-OLD2'],
      } as any);
      // What the pool of replicas answers first; the primary has the rows.
      const replicas = [
        jest
          .spyOn(w.app.get<Repository<TwoFactor>>(getRepositoryToken(TwoFactor)), 'findOne')
          .mockResolvedValue(null),
        jest.spyOn(profiles, 'findOne').mockResolvedValueOnce(null),
      ];
      const ask = () => {
        throw new Error('needs a code');
      };
      try {
        for (const { user: id } of [user, legacy]) {
          await expect(w.service.disableOwn(id, ask)).rejects.toThrow('needs a code');
          expect(await w.service.confirmedFor(id)).not.toBeNull();
        }
      } finally {
        replicas.forEach((replica) => replica.mockRestore());
      }
      expect(await enrolmentOf(user)).not.toBeNull();
      expect(await enrolmentOf(legacy)).not.toBeNull();
    });

    it('never clears an enabled enrolment on the agent profile without a code', async () => {
      const user = staff(w);
      await w.source.getRepository(AgentProfile).save({
        userId: user.user,
        twoFactorEnabled: true,
        twoFactorSecret: new Secret({ size: 20 }).base32,
      } as any);
      // Not seen when it should have been moved.
      const moved = jest.spyOn(w.service, 'confirmedFor').mockResolvedValueOnce(null);
      try {
        await w.service.disableOwn(user.user, () => undefined);
      } finally {
        moved.mockRestore();
      }
      expect(await w.service.confirmedFor(user.user)).not.toBeNull();
    });

    it('leaves what other requests wrote meanwhile alone when it is refused or fails', async () => {
      const { user } = await passed();
      const other = await passed();
      await expect(
        w.service.disableOwn(user.user, async () => {
          const enrolment = (await enrolmentOf(other.user))!;
          expect(await w.service.useRecoveryCode(enrolment, other.recovery[0])).toBe(true);
          throw new Error('stopped');
        }),
      ).rejects.toThrow('stopped');
      const enrolment = (await enrolmentOf(other.user))!;
      expect(w.service.recoveryCodes(enrolment)).toEqual(other.recovery.slice(1, 7));
      expect(await enrolmentOf(user)).not.toBeNull();
    });

    it('does not report success while the enrolment keeps changing', async () => {
      const { user, recovery } = await passed();
      let next = 0;
      await expect(
        w.service.disableOwn(user.user, async () => {
          const enrolment = (await enrolmentOf(user))!;
          expect(await w.service.useRecoveryCode(enrolment, recovery[next])).toBe(true);
          next += 1;
        }),
      ).rejects.toThrow('has changed');
      expect(await enrolmentOf(user)).not.toBeNull();
    });

    it('removes an unfinished setup without a code', async () => {
      const user = staff(w);
      await w.service.setup(user.user, 'user@example.com');
      expect((await user.request(DISABLE, { body: {} })).status).toBe(303);
      expect(await enrolmentOf(user)).toBeNull();
      // Nothing left to remove is not an error either.
      expect((await user.request(DISABLE, { body: {} })).status).toBe(303);
    });
  });

  it('lets an agent who is not an admin enrol, with the secret sealed and never in props', async () => {
    const agent = staff(w, 'agent');
    const index = await agent.page('/escalated/admin/settings/two-factor');
    expect(index.component).toBe('Escalated/Admin/Settings/TwoFactor');
    expect(index.props).toMatchObject({ enabled: false, pending: false, required: false });

    const setup = await agent.request('/escalated/admin/settings/two-factor/setup', { body: {} });
    expect(setup.status).toBe(303);
    const shown = await agent.page('/escalated/admin/settings/two-factor');
    const data = shown.props.flash.two_factor_setup;
    expect(data.qr_uri).toMatch(/^otpauth:\/\/totp\//);
    expect(data.recovery_codes).toHaveLength(8);
    expect(shown.props.pending).toBe(true);
    const secret = new URL(data.qr_uri).searchParams.get('secret')!;
    expect(secret.length).toBeGreaterThanOrEqual(32);

    const row = await w.source.getRepository(TwoFactor).findOneByOrFail({ userId: agent.user });
    expect(row.secret).not.toContain(secret);
    expect(row.recoveryCodes).not.toContain(data.recovery_codes[0]);

    const confirmed = await agent.request('/escalated/admin/settings/two-factor/confirm', {
      body: { code: code(secret) },
    });
    expect(confirmed.status).toBe(303);
    const after = await agent.page('/escalated/admin/settings/two-factor');
    expect(after.props.flash.two_factor_confirmed.recovery_codes).toEqual(data.recovery_codes);
    expect(after.props.enabled).toBe(true);
    expect(JSON.stringify(after)).not.toContain(secret);

    // Confirming proves the second factor for this session.
    expect((await agent.request('/escalated/agent')).status).toBe(200);
  });

  it('resets an enrolment (lost device) through TwoFactorService.reset', async () => {
    const user = staff(w);
    await enrol(w, user.user);
    await w.service.reset(user.user);
    expect(await w.source.getRepository(TwoFactor).countBy({ userId: user.user })).toBe(0);
    expect((await user.request('/escalated/agent')).status).toBe(200);
  });

  it('challenges an enrolment made on the agent profile by an earlier version', async () => {
    const user = staff(w);
    const secret = new Secret({ size: 20 }).base32;
    await w.source.getRepository(AgentProfile).save({
      userId: user.user,
      twoFactorEnabled: true,
      twoFactorSecret: secret,
      twoFactorRecoveryCodes: ['OLD1-OLD2'],
    } as any);

    expect((await user.request('/escalated/agent')).status).toBe(302);
    const profile = await w.source
      .getRepository(AgentProfile)
      .findOneByOrFail({ userId: user.user });
    expect(profile.twoFactorSecret).toBeNull();
    expect(
      (await user.request('/escalated/two-factor/challenge', { body: { code: code(secret) } }))
        .status,
    ).toBe(303);
    expect((await user.request('/escalated/agent')).status).toBe(200);
  });

  it('lets an admin require two-factor at runtime', async () => {
    const admin = staff(w, 'agent,admin');
    expect((await admin.request('/escalated/agent')).status).toBe(200);
    const settings = await admin.page('/escalated/admin/settings');
    expect(settings.props.supported_settings).toContain('two_factor_required');
    expect(settings.props.settings.two_factor_required).toBe(false);

    const saved = await admin.request('/escalated/admin/settings', {
      body: { two_factor_required: true },
    });
    expect(saved.status).toBe(303);

    const res = await admin.request('/escalated/agent');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/escalated/admin/settings/two-factor');
    const page = await admin.page('/escalated/admin/settings/two-factor');
    expect(page.props.required).toBe(true);
    expect(page.props.escalated.two_factor_required).toBe(true);

    await w.source.getRepository(EscalatedSettings).delete({ key: 'two_factor_required' } as any);
  });
});

describe('two-factor with a query cache that is always on', () => {
  it('touches nobody without a user ID, also when TypeORM ignores missing criteria', async () => {
    const nest = await bootEscalatedModule({
      database: {
        type: 'better-sqlite3',
        database: ':memory:',
        invalidWhereValuesBehavior: { null: 'ignore', undefined: 'ignore' },
      },
      escalated: { access: { twoFactor: true }, twoFactor: { secret: KEY } },
    });
    const source = nest.get(DataSource);
    await source.initialize();
    await source.synchronize();
    try {
      const service = nest.get(TwoFactorService);
      const { qr_uri, recovery_codes } = await service.setup(1, 'user@example.com');
      const secret = new URL(qr_uri).searchParams.get('secret')!;
      await service.confirm(1, code(secret));
      const pending = await service.setup(2, 'user@example.com');
      const next = code(new URL(pending.qr_uri).searchParams.get('secret')!);
      await source.getRepository(AgentProfile).save({
        userId: 3,
        twoFactorEnabled: true,
        twoFactorSecret: new Secret({ size: 20 }).base32,
      } as any);
      const rows = async () => [
        await source.getRepository(TwoFactor).find(),
        await source.getRepository(AgentProfile).find(),
      ];
      const stored = await rows();
      const enrolment = (await service.confirmedFor(1))!;
      for (const missing of [null, undefined, ''] as any[]) {
        expect(await service.confirmedFor(missing)).toBeNull();
        const nobody = { ...enrolment, id: missing } as TwoFactor;
        for (const call of [
          () => service.pendingFor(missing),
          () => service.setup(missing, 'user@example.com'),
          () => service.confirm(missing, next),
          () => service.disableOwn(missing, () => undefined),
          () => service.disable(missing),
          () => service.reset(missing),
          () => service.verifyAndConsume(nobody, code(secret, 1)),
          () => service.useRecoveryCode(nobody, recovery_codes[0]),
        ]) {
          await expect(call()).rejects.toThrow('is missing');
        }
        for (const data of [{ displayName: 'Anyone' }, { userId: 9 }]) {
          await expect(nest.get(AgentService).update(missing, data)).rejects.toThrow('is missing');
        }
        expect(await rows()).toEqual(stored);
      }
    } finally {
      await source.destroy();
    }
  });

  it('gives a profile away by its owner now, and without the two-factor table', async () => {
    const nest = await bootEscalatedModule({
      database: {
        type: 'better-sqlite3',
        database: ':memory:',
        cache: { alwaysEnabled: true, duration: 600_000 },
      },
      escalated: { twoFactor: { secret: KEY } },
    });
    const source = nest.get(DataSource);
    await source.initialize();
    await source.synchronize();
    try {
      const agents = nest.get(AgentService);
      const service = nest.get(TwoFactorService);
      const profiles = source.getRepository(AgentProfile);
      const { id } = await profiles.save({ userId: 1 } as any);
      await agents.findById(id);
      // Cached above, so the answer has to be read again.
      const department = await source
        .getRepository(Department)
        .save({ name: 'Billing', slug: 'billing' } as any);
      const renamed = await agents.update(id, { displayName: 'New name' });
      expect(renamed).toMatchObject({ id, displayName: 'New name', departments: [] });
      await expect(agents.findById(id + 1)).rejects.toThrow('not found');
      const made = await agents.create({ userId: 11, departments: [department] });
      expect(made).toMatchObject({ id: id + 1, userId: 11, departments: [{ slug: 'billing' }] });

      // Cached above as the profile of user 1.
      await profiles.update(id, {
        userId: 2,
        twoFactorEnabled: true,
        twoFactorSecret: new Secret({ size: 20 }).base32,
      });
      await agents.update(id, { userId: 3 });
      expect(await service.confirmedFor(2)).not.toBeNull();
      expect(await service.confirmedFor(3)).toBeNull();

      const runner = source.createQueryRunner();
      await runner.dropTable(source.getMetadata(TwoFactor).tablePath);
      await runner.release();
      await agents.update(id, { userId: 4, displayName: 'Next' });
      expect(await profiles.findOne({ where: { id }, cache: false })).toMatchObject({
        userId: 4,
        displayName: 'Next',
      });
    } finally {
      await source.destroy();
    }
  });

  it('does not decide from cached answers', async () => {
    const nest = await bootEscalatedModule({
      database: {
        type: 'better-sqlite3',
        database: ':memory:',
        cache: { alwaysEnabled: true, duration: 600_000 },
      },
      escalated: { access: { twoFactor: true }, twoFactor: { secret: KEY } },
    });
    const source = nest.get(DataSource);
    await source.initialize();
    await source.synchronize();
    try {
      const service = nest.get(TwoFactorService);
      const ask = () => {
        throw new Error('needs a code');
      };
      // Every read below has been answered with "none" before.
      const none = async (userId: number) => {
        expect(await service.confirmedFor(userId)).toBeNull();
        expect(await service.pendingFor(userId)).toBeNull();
        await service.disableOwn(userId, ask);
      };

      await none(1);
      const setup = await service.setup(1, 'user@example.com');
      const once = code(new URL(setup.qr_uri).searchParams.get('secret')!);
      expect(await service.confirm(1, once)).not.toBeNull();
      expect(await service.confirmedFor(1)).not.toBeNull();
      await expect(service.disableOwn(1, ask)).rejects.toThrow('needs a code');

      await none(2);
      await source.getRepository(AgentProfile).save({
        userId: 2,
        twoFactorEnabled: true,
        twoFactorSecret: new Secret({ size: 20 }).base32,
      } as any);
      await expect(service.disableOwn(2, ask)).rejects.toThrow('needs a code');
      expect(await service.confirmedFor(2)).not.toBeNull();
    } finally {
      await source.destroy();
    }
  });
});

describe('two-factor required by configuration', () => {
  let w: World;
  beforeAll(async () => {
    w = await world(true, { twoFactor: { secret: KEY, required: true } });
  });
  afterAll(async () => {
    await w?.app.close();
  });

  it('sends staff without an enrolment to enrol, and nowhere else', async () => {
    const agent = staff(w);
    const res = await agent.request('/escalated/agent');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/escalated/admin/settings/two-factor');
    const json = await agent.request('/escalated/agent/tickets', { json: true });
    expect(json.status).toBe(403);

    const page = await agent.page('/escalated/admin/settings/two-factor');
    expect(page.props.required).toBe(true);
    expect(
      (await agent.request('/escalated/admin/settings/two-factor/setup', { body: {} })).status,
    ).toBe(303);
  });
});

describe('two-factor and API tokens', () => {
  it('does not challenge the token API', async () => {
    const { app, source, base } = await bootUi({
      access: { twoFactor: true },
      twoFactor: { secret: KEY },
      agentGuard: ApiTokenGuard,
    } as any);
    try {
      const service = app.get(TwoFactorService);
      await enrol({ app, source, base, service }, 1234);
      const { plainTextToken } = await app.get(ApiTokenService).create({
        name: 't',
        userId: 1234,
        abilities: ['agent'],
      });
      const res = await fetch(`${base}/escalated/agent/tickets`, {
        headers: { authorization: `Bearer ${plainTextToken}`, accept: 'application/json' },
      });
      expect(res.status).toBe(200);
    } finally {
      await app.close();
    }
  });
});
