import { parseSwitch, ticketMailSwitches } from '../../../src/services/email/ticket-mail-settings';
import type { SettingsService } from '../../../src/services/settings.service';

describe('ticket mail switches', () => {
  const ENV = ['ESCALATED_NOTIFY_AGENTS_BY_EMAIL', 'ESCALATED_NOTIFY_REQUESTERS_BY_EMAIL'];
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

  const settings = (stored: Record<string, string> = {}) =>
    ({ get: async (key: string) => stored[key] ?? null }) as unknown as SettingsService;

  it('reads the usual spellings of a switch', () => {
    for (const on of [true, 1, '1', 'true', 'TRUE', ' on ', 'yes'])
      expect(parseSwitch(on)).toBe(true);
    for (const off of [false, 0, '0', 'false', 'off', 'no']) expect(parseSwitch(off)).toBe(false);
    for (const unknown of [null, undefined, '', 'maybe', {}])
      expect(parseSwitch(unknown)).toBeNull();
  });

  it('is off for an install that set nothing', async () => {
    expect(await ticketMailSwitches(settings(), {})).toEqual({ agents: false, requesters: false });
  });

  it('takes the admin setting over the module option over the environment', async () => {
    process.env.ESCALATED_NOTIFY_AGENTS_BY_EMAIL = 'true';
    process.env.ESCALATED_NOTIFY_REQUESTERS_BY_EMAIL = 'true';
    expect(await ticketMailSwitches(settings(), {})).toEqual({ agents: true, requesters: true });

    const options = { notifications: { agentsByEmail: false, requestersByEmail: true } };
    expect(await ticketMailSwitches(settings(), options)).toEqual({
      agents: false,
      requesters: true,
    });

    expect(
      await ticketMailSwitches(
        settings({ notify_agents_by_email: 'true', notify_requesters_by_email: 'false' }),
        options,
      ),
    ).toEqual({ agents: true, requesters: false });
  });

  it('ignores an empty or unreadable stored value', async () => {
    const options = { notifications: { agentsByEmail: true } };
    expect(await ticketMailSwitches(settings({ notify_agents_by_email: '' }), options)).toEqual({
      agents: true,
      requesters: false,
    });
  });
});
