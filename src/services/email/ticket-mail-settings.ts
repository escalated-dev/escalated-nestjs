import type { EscalatedModuleOptions } from '../../config/escalated.config';
import type { SettingsService } from '../settings.service';

/** Admin setting: email agents about ticket activity. */
export const NOTIFY_AGENTS_BY_EMAIL = 'notify_agents_by_email';
/** Admin setting: email requesters about status changes, and host-user requesters. */
export const NOTIFY_REQUESTERS_BY_EMAIL = 'notify_requesters_by_email';

export interface TicketMailSwitches {
  agents: boolean;
  requesters: boolean;
}

/** `true` / `false` for the usual spellings of a switch, else null. */
export function parseSwitch(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(text)) return true;
  if (['0', 'false', 'off', 'no'].includes(text)) return false;
  return null;
}

async function resolveSwitch(
  settings: SettingsService,
  key: string,
  configured: boolean | undefined,
  env: string,
): Promise<boolean> {
  const stored = parseSwitch(await settings.get(key));
  if (stored !== null) return stored;
  if (typeof configured === 'boolean') return configured;
  return parseSwitch(process.env[env]) ?? false;
}

/**
 * Which ticket notification emails are on: the admin setting, else the
 * module option, else the environment, else off. Existing installs stay quiet
 * until an admin or the host turns them on.
 */
export async function ticketMailSwitches(
  settings: SettingsService,
  options: EscalatedModuleOptions | undefined,
): Promise<TicketMailSwitches> {
  return {
    agents: await resolveSwitch(
      settings,
      NOTIFY_AGENTS_BY_EMAIL,
      options?.notifications?.agentsByEmail,
      'ESCALATED_NOTIFY_AGENTS_BY_EMAIL',
    ),
    requesters: await resolveSwitch(
      settings,
      NOTIFY_REQUESTERS_BY_EMAIL,
      options?.notifications?.requestersByEmail,
      'ESCALATED_NOTIFY_REQUESTERS_BY_EMAIL',
    ),
  };
}
