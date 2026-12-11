import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { EscalatedSettings } from '../../src/entities';
import { bootUi, cookieFrom, expectManifestProps, inertiaFetch, page } from './ui-harness';

jest.setTimeout(60000);

const REPLY_KEYS = [
  'agent_replies_enabled',
  'agent_replies_require_authentication',
  'agent_replies_allowed_domains',
  'agent_replies_notify_on_rejection',
  'agent_replies_trusted_authserv_ids',
  'reopen_on_requester_reply',
  'reopen_on_agent_reply',
  'strip_quoted_requester_replies',
];

const INBOUND = { replyDomain: 'reply.test', replySecret: 'secret', webhookSecret: 'hook' };
const asAdmin = { as: 'admin' as const };

/**
 * The reply-by-email options on Escalated/Admin/Settings, as escalated-laravel
 * sends them: listed in `supported_settings`, valued in `settings`, and
 * `agent_replies_notice` when agent replies cannot be turned on yet.
 */
describe('reply-by-email settings on the admin Settings page', () => {
  describe('with inbound email and a staff check', () => {
    let app: INestApplication;
    let source: DataSource;
    let base: string;

    beforeAll(async () => {
      ({ app, source, base } = await bootUi({
        inbound: { ...INBOUND, agentReplies: { allowedDomains: ['example.com'] } },
        ticketAccess: { resolveUser: (id) => ({ id, isAgent: true, isAdmin: false }) },
      }));
    });

    afterAll(async () => {
      await app?.close();
    });

    const save = (body: unknown) =>
      inertiaFetch(base, '/escalated/admin/settings', {
        ...asAdmin,
        method: 'POST',
        body,
        headers: { referer: `${base}/escalated/admin/settings` },
      });

    it('lists every option with its value, falling back to the module options', async () => {
      const result = await page(base, '/escalated/admin/settings', asAdmin);
      expectManifestProps(result);
      expect(result.props.supported_settings).toEqual(expect.arrayContaining(REPLY_KEYS));
      expect(result.props.agent_replies_notice).toBeNull();
      expect(result.props.settings).toMatchObject({
        agent_replies_enabled: false,
        agent_replies_require_authentication: true,
        agent_replies_allowed_domains: 'example.com',
        agent_replies_notify_on_rejection: true,
        agent_replies_trusted_authserv_ids: '',
        reopen_on_requester_reply: 'never',
        reopen_on_agent_reply: 'never',
        strip_quoted_requester_replies: false,
      });
    });

    it('saves the options, and a saved value wins over the module options', async () => {
      const res = await save({
        agent_replies_enabled: true,
        agent_replies_require_authentication: false,
        agent_replies_allowed_domains: '@Example.org, example.net',
        agent_replies_trusted_authserv_ids: 'MX.Google.com',
        reopen_on_requester_reply: 'always',
        reopen_on_agent_reply: 'resolved_only',
        strip_quoted_requester_replies: true,
      });
      expect(res.status).toBe(303);
      const next = await page(base, '/escalated/admin/settings', {
        ...asAdmin,
        headers: { cookie: cookieFrom(res) },
      });
      expect(next.props.flash.success).toBe('Settings updated.');
      expect(next.props.settings).toMatchObject({
        agent_replies_enabled: true,
        agent_replies_require_authentication: false,
        agent_replies_allowed_domains: 'example.org, example.net',
        agent_replies_trusted_authserv_ids: 'mx.google.com',
        reopen_on_requester_reply: 'always',
        reopen_on_agent_reply: 'resolved_only',
        strip_quoted_requester_replies: true,
      });
      const stored = await source
        .getRepository(EscalatedSettings)
        .findOneBy({ key: 'agent_replies_allowed_domains' });
      expect(stored?.value).toBe('example.org, example.net');
    });

    it('sends invalid values back with errors and saves nothing', async () => {
      const repo = source.getRepository(EscalatedSettings);
      const before = await repo.count();
      const res = await save({
        agent_replies_enabled: 'perhaps',
        agent_replies_allowed_domains: 'example.com, not a domain',
        agent_replies_trusted_authserv_ids: 'mx/1',
        reopen_on_agent_reply: 'sometimes',
      });
      expect(res.status).toBe(303);
      const next = await page(base, '/escalated/admin/settings', {
        ...asAdmin,
        headers: { cookie: cookieFrom(res) },
      });
      expect(Object.keys(next.props.errors).sort()).toEqual([
        'agent_replies_allowed_domains',
        'agent_replies_enabled',
        'agent_replies_trusted_authserv_ids',
        'reopen_on_agent_reply',
      ]);
      expect(await repo.count()).toBe(before);
    });
  });

  describe('without what agent replies need', () => {
    let app: INestApplication;
    let base: string;

    afterEach(async () => {
      await app?.close();
    });

    it('offers no reply options and no notice without inbound email', async () => {
      ({ app, base } = await bootUi());
      const result = await page(base, '/escalated/admin/settings', asAdmin);
      for (const key of REPLY_KEYS) expect(result.props.supported_settings).not.toContain(key);
      expect(result.props.agent_replies_notice).toBeNull();
    });

    it('leaves out the agent options and says why without a staff check', async () => {
      ({ app, base } = await bootUi({ inbound: INBOUND }));
      const result = await page(base, '/escalated/admin/settings', asAdmin);
      expect(result.props.supported_settings).toEqual(
        expect.arrayContaining([
          'reopen_on_requester_reply',
          'reopen_on_agent_reply',
          'strip_quoted_requester_replies',
        ]),
      );
      expect(result.props.supported_settings).not.toContain('agent_replies_enabled');
      expect(result.props.agent_replies_notice).toContain('ticketAccess.resolveUser');

      // An agent option posted anyway is not saved.
      const res = await inertiaFetch(base, '/escalated/admin/settings', {
        ...asAdmin,
        method: 'POST',
        body: { agent_replies_enabled: true, reopen_on_agent_reply: 'always' },
        headers: { referer: `${base}/escalated/admin/settings` },
      });
      expect(res.status).toBe(303);
      const next = await page(base, '/escalated/admin/settings', asAdmin);
      expect(next.props.settings.agent_replies_enabled).toBeUndefined();
      expect(next.props.settings.reopen_on_agent_reply).toBe('always');
    });

    it('says a signing secret is needed without one', async () => {
      ({ app, base } = await bootUi({
        inbound: { ...INBOUND, replySecret: '' },
        ticketAccess: { resolveUser: (id) => ({ id, isAgent: true, isAdmin: false }) },
      }));
      const result = await page(base, '/escalated/admin/settings', asAdmin);
      expect(result.props.supported_settings).not.toContain('agent_replies_enabled');
      expect(result.props.agent_replies_notice).toContain('signing secret');
    });
  });
});
