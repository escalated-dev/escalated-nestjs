import { Inject, Injectable, Optional } from '@nestjs/common';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import { SettingsService } from '../settings.service';
import { parseSwitch } from './ticket-mail-settings';

/** Reopen a resolved or closed ticket. */
export const REOPEN_ALWAYS = 'always';
/** Reopen a resolved ticket; leave a closed one closed. */
export const REOPEN_RESOLVED_ONLY = 'resolved_only';
/** Never change the status. */
export const REOPEN_NEVER = 'never';

export const REOPEN_MODES = [REOPEN_ALWAYS, REOPEN_RESOLVED_ONLY, REOPEN_NEVER] as const;
export type ReopenMode = (typeof REOPEN_MODES)[number];
export type ReplyKind = 'requester' | 'agent';

/*
 * Setting keys, shared with every Escalated backend and the shared Settings
 * page. Setting key -> module option (inbound.) -> env variable -> default:
 *
 *   agent_replies_enabled                agentReplies.enabled                ESCALATED_AGENT_EMAIL_REPLIES                      false
 *   agent_replies_require_authentication agentReplies.requireAuthentication  ESCALATED_AGENT_EMAIL_REPLIES_REQUIRE_AUTH         true
 *   agent_replies_allowed_domains        agentReplies.allowedDomains         -                                                  [] (any)
 *   agent_replies_notify_on_rejection    agentReplies.notifyOnRejection      -                                                  true
 *   agent_replies_trusted_authserv_ids   agentReplies.trustedAuthservIds     ESCALATED_AGENT_EMAIL_REPLIES_TRUSTED_AUTHSERV_IDS [] (none)
 *   reopen_on_requester_reply            reopenOnReply.requester             ESCALATED_REOPEN_ON_REQUESTER_REPLY                never
 *   reopen_on_agent_reply                reopenOnReply.agent                 ESCALATED_REOPEN_ON_AGENT_REPLY                    never
 *   strip_quoted_requester_replies       stripQuotedRequesterReplies         ESCALATED_STRIP_QUOTED_REQUESTER_REPLIES           false
 *
 * reopen_on_requester_reply defaults to `never` here, unlike escalated-laravel's
 * `always`, because an emailed requester reply has never reopened a ticket in
 * this package and existing installs must behave as before.
 */
export const AGENT_REPLIES_ENABLED = 'agent_replies_enabled';
export const AGENT_REPLIES_REQUIRE_AUTHENTICATION = 'agent_replies_require_authentication';
export const AGENT_REPLIES_ALLOWED_DOMAINS = 'agent_replies_allowed_domains';
export const AGENT_REPLIES_NOTIFY_ON_REJECTION = 'agent_replies_notify_on_rejection';
export const AGENT_REPLIES_TRUSTED_AUTHSERV_IDS = 'agent_replies_trusted_authserv_ids';
export const REOPEN_ON_REQUESTER_REPLY = 'reopen_on_requester_reply';
export const REOPEN_ON_AGENT_REPLY = 'reopen_on_agent_reply';
export const STRIP_QUOTED_REQUESTER_REPLIES = 'strip_quoted_requester_replies';

/** The settings that only matter for agent replies. */
export const AGENT_REPLY_SETTING_KEYS = [
  AGENT_REPLIES_ENABLED,
  AGENT_REPLIES_REQUIRE_AUTHENTICATION,
  AGENT_REPLIES_ALLOWED_DOMAINS,
  AGENT_REPLIES_NOTIFY_ON_REJECTION,
  AGENT_REPLIES_TRUSTED_AUTHSERV_IDS,
] as const;

/** Every reply-by-email setting, in the order the Settings page lists them. */
export const REPLY_BY_EMAIL_SETTING_KEYS = [
  ...AGENT_REPLY_SETTING_KEYS,
  REOPEN_ON_REQUESTER_REPLY,
  REOPEN_ON_AGENT_REPLY,
  STRIP_QUOTED_REQUESTER_REPLIES,
] as const;

const REOPEN_DEFAULTS: Record<ReplyKind, ReopenMode> = {
  requester: REOPEN_NEVER,
  agent: REOPEN_NEVER,
};

const REOPEN_ENV: Record<ReplyKind, string> = {
  requester: 'ESCALATED_REOPEN_ON_REQUESTER_REPLY',
  agent: 'ESCALATED_REOPEN_ON_AGENT_REPLY',
};

export function isReopenMode(value: unknown): value is ReopenMode {
  return typeof value === 'string' && (REOPEN_MODES as readonly string[]).includes(value);
}

/**
 * Domains (or authserv-ids) from text separated by commas, spaces, semicolons
 * or new lines, or from a list: lower-cased, without a leading "@" or a
 * trailing dot, without repeats.
 */
export function parseDomainList(value: unknown): string[] {
  const items = Array.isArray(value)
    ? value
    : String(value ?? '')
        .split(/[\s,;]+/)
        .filter(Boolean);
  const out: string[] = [];
  for (const item of items) {
    const domain = String(item ?? '')
      .trim()
      .replace(/^[@.\s]+|[@.\s]+$/g, '')
      .toLowerCase();
    if (domain && !out.includes(domain)) out.push(domain);
  }
  return out;
}

/** A domain name such as example.com (as escalated-laravel validates it). */
export function isDomainName(value: string): boolean {
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(value);
}

/** An authserv-id such as mx.google.com. */
export function isAuthservId(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9._-]{0,251}[a-z0-9])?$/.test(value);
}

/**
 * The inbound email options an admin can change on the Settings page. Each one
 * reads the stored setting first (escalated_settings), then the module option
 * under `inbound`, then the environment, then the default, so a host that
 * never opens the Settings page keeps whatever its config says.
 */
@Injectable()
export class InboundEmailSettings {
  constructor(
    private readonly settings: SettingsService,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  private get inbound() {
    return this.options?.inbound;
  }

  private async flag(
    key: string,
    configured: boolean | undefined,
    env: string | null,
    fallback: boolean,
  ): Promise<boolean> {
    const stored = parseSwitch(await this.settings.get(key));
    if (stored !== null) return stored;
    if (typeof configured === 'boolean') return configured;
    return (env ? parseSwitch(process.env[env]) : null) ?? fallback;
  }

  private async list(key: string, configured: unknown, env: string | null): Promise<string[]> {
    const stored = await this.settings.get(key);
    if (stored !== null) return parseDomainList(stored);
    if (configured !== undefined && configured !== null) return parseDomainList(configured);
    return env ? parseDomainList(process.env[env] ?? '') : [];
  }

  /** The inbound secret that signs reply addresses, or '' when none is set. */
  replySecret(): string {
    return this.inbound?.replySecret ?? '';
  }

  /** The domain reply addresses are written for, or '' when none is set. */
  replyDomain(): string {
    return this.inbound?.replyDomain ?? '';
  }

  /**
   * What agent replies still need from the host before they can work, as a
   * sentence for the Settings page, or null when nothing is missing.
   */
  agentRepliesUnavailableReason(): string | null {
    if (!this.inbound || !this.replySecret() || !this.replyDomain()) {
      return 'Agent replies by email need a signing secret. Set inbound.replySecret and inbound.replyDomain in EscalatedModule.forRoot() to turn them on here.';
    }
    if (!this.options?.ticketAccess?.resolveUser) {
      return 'Agent replies by email need to know who is staff. Set ticketAccess.resolveUser in EscalatedModule.forRoot() to turn them on here.';
    }
    return null;
  }

  /** The agent replies switch as configured (setting, option, env, default false). */
  async agentRepliesSwitch(): Promise<boolean> {
    return this.flag(
      AGENT_REPLIES_ENABLED,
      this.inbound?.agentReplies?.enabled,
      'ESCALATED_AGENT_EMAIL_REPLIES',
      false,
    );
  }

  /**
   * Whether agent replies by email are on: switched on, and the host has
   * everything they need (agentRepliesUnavailableReason).
   */
  async agentRepliesEnabled(): Promise<boolean> {
    if (this.agentRepliesUnavailableReason() !== null) return false;
    return this.agentRepliesSwitch();
  }

  async agentRepliesRequireAuthentication(): Promise<boolean> {
    return this.flag(
      AGENT_REPLIES_REQUIRE_AUTHENTICATION,
      this.inbound?.agentReplies?.requireAuthentication,
      'ESCALATED_AGENT_EMAIL_REPLIES_REQUIRE_AUTH',
      true,
    );
  }

  async agentRepliesNotifyOnRejection(): Promise<boolean> {
    return this.flag(
      AGENT_REPLIES_NOTIFY_ON_REJECTION,
      this.inbound?.agentReplies?.notifyOnRejection,
      null,
      true,
    );
  }

  /** Sender domains allowed to post agent replies, lower-cased; empty means any. */
  async agentRepliesAllowedDomains(): Promise<string[]> {
    return this.list(
      AGENT_REPLIES_ALLOWED_DOMAINS,
      this.inbound?.agentReplies?.allowedDomains,
      null,
    );
  }

  /**
   * Authentication-Results authserv-ids to trust, lower-cased. Empty means no
   * header is trusted, so agent replies through Postmark or Mailgun cannot pass
   * sender authentication. SES verdicts do not need it.
   */
  async trustedAuthservIds(): Promise<string[]> {
    return this.list(
      AGENT_REPLIES_TRUSTED_AUTHSERV_IDS,
      this.inbound?.agentReplies?.trustedAuthservIds,
      'ESCALATED_AGENT_EMAIL_REPLIES_TRUSTED_AUTHSERV_IDS',
    );
  }

  /** How an emailed reply of this kind changes a resolved or closed ticket. */
  async reopenOnReply(kind: ReplyKind): Promise<ReopenMode> {
    const stored = await this.settings.get(
      kind === 'agent' ? REOPEN_ON_AGENT_REPLY : REOPEN_ON_REQUESTER_REPLY,
    );
    if (isReopenMode(stored)) return stored;
    const configured = this.inbound?.reopenOnReply?.[kind];
    if (isReopenMode(configured)) return configured;
    const env = process.env[REOPEN_ENV[kind]];
    return isReopenMode(env) ? env : REOPEN_DEFAULTS[kind];
  }

  /** Whether quoted history is cut from a requester's emailed reply. */
  async stripQuotedRequesterReplies(): Promise<boolean> {
    return this.flag(
      STRIP_QUOTED_REQUESTER_REPLIES,
      this.inbound?.stripQuotedRequesterReplies,
      'ESCALATED_STRIP_QUOTED_REQUESTER_REPLIES',
      false,
    );
  }

  /**
   * Whether notifications carry the "reply above this line" marker: only when
   * something cuts at it, so mail is unchanged for installs that use neither
   * option.
   */
  async replyMarkerEnabled(): Promise<boolean> {
    return (await this.agentRepliesEnabled()) || (await this.stripQuotedRequesterReplies());
  }

  /** The values the Settings page shows, keyed as the shared page expects. */
  async pageValues(): Promise<Record<string, boolean | string>> {
    return {
      [AGENT_REPLIES_ENABLED]: await this.agentRepliesSwitch(),
      [AGENT_REPLIES_REQUIRE_AUTHENTICATION]: await this.agentRepliesRequireAuthentication(),
      [AGENT_REPLIES_ALLOWED_DOMAINS]: (await this.agentRepliesAllowedDomains()).join(', '),
      [AGENT_REPLIES_NOTIFY_ON_REJECTION]: await this.agentRepliesNotifyOnRejection(),
      [AGENT_REPLIES_TRUSTED_AUTHSERV_IDS]: (await this.trustedAuthservIds()).join(', '),
      [REOPEN_ON_REQUESTER_REPLY]: await this.reopenOnReply('requester'),
      [REOPEN_ON_AGENT_REPLY]: await this.reopenOnReply('agent'),
      [STRIP_QUOTED_REQUESTER_REPLIES]: await this.stripQuotedRequesterReplies(),
    };
  }
}
