import {
  InboundEmailSettings,
  isAuthservId,
  isDomainName,
  parseDomainList,
} from '../../../src/services/email/inbound-email-settings';
import type { EscalatedModuleOptions } from '../../../src/config/escalated.config';

function settingsWith(stored: Record<string, string> = {}, options: EscalatedModuleOptions = {}) {
  const store = { get: jest.fn(async (key: string) => stored[key] ?? null) };
  return new InboundEmailSettings(store as any, options);
}

const INBOUND = { replyDomain: 'reply.test', replySecret: 's', webhookSecret: 'w' };
const READY: EscalatedModuleOptions = {
  inbound: INBOUND,
  ticketAccess: { resolveUser: (id) => ({ id, isAgent: true, isAdmin: false }) },
};

const ENV = [
  'ESCALATED_AGENT_EMAIL_REPLIES',
  'ESCALATED_AGENT_EMAIL_REPLIES_REQUIRE_AUTH',
  'ESCALATED_AGENT_EMAIL_REPLIES_TRUSTED_AUTHSERV_IDS',
  'ESCALATED_REOPEN_ON_REQUESTER_REPLY',
  'ESCALATED_REOPEN_ON_AGENT_REPLY',
  'ESCALATED_STRIP_QUOTED_REQUESTER_REPLIES',
];

describe('InboundEmailSettings', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of ENV) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("has the documented defaults, which keep today's behaviour", async () => {
    const settings = settingsWith({}, READY);
    expect(await settings.pageValues()).toEqual({
      agent_replies_enabled: false,
      agent_replies_require_authentication: true,
      agent_replies_allowed_domains: '',
      agent_replies_notify_on_rejection: true,
      agent_replies_trusted_authserv_ids: '',
      reopen_on_requester_reply: 'never',
      reopen_on_agent_reply: 'never',
      strip_quoted_requester_replies: false,
    });
    expect(await settings.agentRepliesEnabled()).toBe(false);
    expect(await settings.replyMarkerEnabled()).toBe(false);
  });

  it('reads a saved setting first, then the module option, then the environment', async () => {
    process.env.ESCALATED_AGENT_EMAIL_REPLIES = 'true';
    process.env.ESCALATED_REOPEN_ON_AGENT_REPLY = 'always';
    process.env.ESCALATED_AGENT_EMAIL_REPLIES_TRUSTED_AUTHSERV_IDS = 'mx.env.test, mx2.env.test';
    expect(await settingsWith({}, READY).agentRepliesEnabled()).toBe(true);
    expect(await settingsWith({}, READY).reopenOnReply('agent')).toBe('always');
    expect(await settingsWith({}, READY).trustedAuthservIds()).toEqual([
      'mx.env.test',
      'mx2.env.test',
    ]);

    const configured: EscalatedModuleOptions = {
      ...READY,
      inbound: {
        ...INBOUND,
        agentReplies: { enabled: false, trustedAuthservIds: ['MX.Option.test'] },
        reopenOnReply: { agent: 'resolved_only', requester: 'always' },
      },
    };
    expect(await settingsWith({}, configured).agentRepliesEnabled()).toBe(false);
    expect(await settingsWith({}, configured).reopenOnReply('agent')).toBe('resolved_only');
    expect(await settingsWith({}, configured).reopenOnReply('requester')).toBe('always');
    expect(await settingsWith({}, configured).trustedAuthservIds()).toEqual(['mx.option.test']);

    const stored = settingsWith(
      {
        agent_replies_enabled: 'true',
        reopen_on_agent_reply: 'never',
        agent_replies_trusted_authserv_ids: '',
      },
      configured,
    );
    expect(await stored.agentRepliesEnabled()).toBe(true);
    expect(await stored.reopenOnReply('agent')).toBe('never');
    // A list saved empty on the page means none, whatever config says.
    expect(await stored.trustedAuthservIds()).toEqual([]);
  });

  it('ignores a reopen value that is not one of the modes', async () => {
    const settings = settingsWith(
      { reopen_on_agent_reply: 'sometimes' },
      { ...READY, inbound: { ...INBOUND, reopenOnReply: { agent: 'often' as any } } },
    );
    expect(await settings.reopenOnReply('agent')).toBe('never');
  });

  it('keeps agent replies off until the host has a secret and a staff check', async () => {
    const stored = { agent_replies_enabled: 'true' };
    expect(await settingsWith(stored, {}).agentRepliesEnabled()).toBe(false);
    expect(
      await settingsWith(stored, {
        ...READY,
        inbound: { ...INBOUND, replySecret: '' },
      }).agentRepliesEnabled(),
    ).toBe(false);
    const noStaffCheck = settingsWith(stored, { inbound: INBOUND });
    expect(await noStaffCheck.agentRepliesEnabled()).toBe(false);
    expect(noStaffCheck.agentRepliesUnavailableReason()).toContain('ticketAccess.resolveUser');
    expect(settingsWith(stored, {}).agentRepliesUnavailableReason()).toContain('signing secret');
    expect(settingsWith(stored, READY).agentRepliesUnavailableReason()).toBeNull();
    expect(await settingsWith(stored, READY).agentRepliesEnabled()).toBe(true);
  });

  it('adds the reply marker while either option is on', async () => {
    expect(
      await settingsWith({ strip_quoted_requester_replies: '1' }, READY).replyMarkerEnabled(),
    ).toBe(true);
    expect(await settingsWith({ agent_replies_enabled: 'true' }, READY).replyMarkerEnabled()).toBe(
      true,
    );
  });

  it('parses and checks domain lists', () => {
    expect(parseDomainList(' @Example.com, example.com;\nsub.example.org. ')).toEqual([
      'example.com',
      'sub.example.org',
    ]);
    expect(parseDomainList(['A.test', ' '])).toEqual(['a.test']);
    expect(isDomainName('example.com')).toBe(true);
    expect(isDomainName('not a domain')).toBe(false);
    expect(isDomainName('localhost')).toBe(false);
    expect(isAuthservId('mx.google.com')).toBe(true);
    expect(isAuthservId('mx_1')).toBe(true);
    expect(isAuthservId('mx google')).toBe(false);
  });
});
