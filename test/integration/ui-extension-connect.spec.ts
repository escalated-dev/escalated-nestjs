import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ApiToken } from '../../src/entities';
import { AGENT, apiFetch, bootUi, expectManifestProps, inertiaFetch } from './ui-harness';

jest.setTimeout(60000);

const API = '/escalated/api/v1';
const PAGE = '/escalated/agent/connect-extension';
const LIST = '/escalated/agent/browser-extensions';
const ID = 'a'.repeat(32);
const URI = 'https://' + ID + '.chromiumapp.org/';
const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const details = {
  redirect_uri: URI,
  code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  code_challenge_method: 'S256',
  state: 'state',
  client_name: 'x'.repeat(75),
};

describe('browser extension', () => {
  let app: INestApplication, source: DataSource, base: string;
  let staff = true;
  beforeAll(async () => {
    ({ app, source, base } = await bootUi({
      ticketAccess: {
        resolveUser: async (id) => ({ id, isAgent: staff && Number(id) === AGENT, isAdmin: false }),
      },
    }));
  });
  afterAll(async () => {
    await app?.close();
  });
  beforeEach(async () => {
    staff = true;
    await source.getRepository(ApiToken).clear();
  });
  const consent = async () => {
    const response = await inertiaFetch(base, PAGE + '?' + new URLSearchParams(details));
    expect(response.status).toBe(200);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    const page = await response.json();
    expect(page.component).toBe('Escalated/Agent/ConnectExtension');
    expect(page.props).toMatchObject({ extension_id: ID, client_name: 'x'.repeat(64) });
    expectManifestProps(page);
    const cookie = response.headers.get('set-cookie')?.match(/XSRF-TOKEN=([^;]+)/);
    if (!cookie) throw new Error('no CSRF cookie');
    return { cookie: cookie[0], 'x-xsrf-token': cookie[1] };
  };
  const approve = async () => {
    const response = await inertiaFetch(base, PAGE + '/approve', {
      body: details,
      headers: await consent(),
    });
    expect(response.status).toBe(409);
    const url = new URL(response.headers.get('x-inertia-location')!);
    expect(url.origin + '/').toBe(URI);
    expect(url.searchParams.get('state')).toBe('state');
    return url.searchParams.get('code')!;
  };
  const exchange = (code: string, extra: Record<string, unknown> = {}) =>
    fetch(base + API + '/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, redirect_uri: URI, code_verifier: verifier, ...extra }),
    });
  const revoke = (token: string) =>
    fetch(base + API + '/auth/revoke', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
    });

  it('discovers consent without leaking the version', async () => {
    const res = await fetch(base + API + '/meta', { headers: { authorization: 'Bearer invalid' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('vary')).toContain('Authorization');
    expect(res.headers.get('cache-control')).toContain('no-store');
    const data = await res.json();
    expect(data).toMatchObject({ backend: 'nestjs', connect_url: base + PAGE, api_version: '1.0' });
    expect(data).not.toHaveProperty('backend_version');
  });
  it('requires exact redirects, a staff session and a CSRF token', async () => {
    for (const suffix of ['\n', '?x', 'extra']) {
      const res = await inertiaFetch(
        base,
        PAGE + '?redirect_uri=' + encodeURIComponent(URI + suffix),
      );
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    expect((await inertiaFetch(base, PAGE + '/approve', { body: details })).status).toBe(403);
    expect(
      (await inertiaFetch(base, PAGE + '?' + new URLSearchParams(details), { as: 'customer' }))
        .status,
    ).toBe(403);
    const denial = await inertiaFetch(base, PAGE + '/deny', {
      headers: await consent(),
      body: details,
    });
    expect(denial.headers.get('x-inertia-location')).toBe(URI + '?error=access_denied&state=state');
  });
  it('issues a scoped token once and revokes on replay', async () => {
    const code = await approve();
    expect((await exchange(code, { code_verifier: null })).status).toBe(422);
    const res = await exchange(code);
    expect(res.status).toBe(200);
    const { token } = await res.json();
    const headers = { authorization: 'Bearer ' + token };
    expect(
      (await (await fetch(base + API + '/meta', { headers })).json()).backend_version,
    ).toBeTruthy();
    const row = await source.getRepository(ApiToken).findOneByOrFail({ userId: AGENT });
    expect(row).toMatchObject({ kind: 'browser_extension', extensionId: ID, abilities: ['agent'] });
    expect(row.token).not.toBe(token);
    const list = await (await inertiaFetch(base, LIST)).json();
    expect(list.component).toBe('Escalated/Agent/BrowserExtensions');
    expectManifestProps(list);
    expect(list.props.tokens[0]).toMatchObject({ id: row.id, extension_id: ID });
    const denied = await inertiaFetch(base, LIST + '/' + row.id, {
      method: 'DELETE',
      headers: { ...(await consent()), 'x-user': '22' },
    });
    // The Inertia error handler sends failed forms back. API clients see the 404.
    expect(denied.status).toBe(303);
    expect(
      (
        await apiFetch(base, LIST + '/' + row.id, {
          method: 'DELETE',
          headers: { ...(await consent()), 'x-user': '22' },
        })
      ).status,
    ).toBe(404);
    expect(await source.getRepository(ApiToken).existsBy({ id: row.id })).toBe(true);
    expect((await exchange(code)).status).toBe(400);
    expect((await revoke(token)).status).toBe(401);
  });
  it('allows self-revocation', async () => {
    const { token } = await (await exchange(await approve())).json();
    expect((await revoke(token)).status).toBe(204);
    expect((await revoke(token)).status).toBe(401);
  });
  it('burns the code on failed verification and checks current staff membership', async () => {
    const code = await approve();
    expect((await exchange(code, { code_verifier: 'b'.repeat(43) })).status).toBe(400);
    expect((await exchange(code)).status).toBe(400);
    const stale = await approve();
    staff = false;
    expect((await exchange(stale)).status).toBe(400);
  });
  it('limits malformed exchanges to ten per minute per IP', async () => {
    const isolated = await bootUi();
    try {
      const request = () => fetch(isolated.base + API + '/auth/exchange', { method: 'POST' });
      for (let i = 0; i < 10; i++) expect((await request()).status).toBe(422);
      const limited = await request();
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBeTruthy();
      const meta = await (await fetch(isolated.base + API + '/meta')).json();
      expect(meta.connect_url).toBeNull();
      expect(meta.features).not.toContain('auth.exchange');
    } finally {
      await isolated.app.close();
    }
  });
});
