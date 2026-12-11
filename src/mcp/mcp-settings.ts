import { Inject, Injectable, Optional } from '@nestjs/common';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../config/escalated.config';
import { SettingsService } from '../services/settings.service';
import { routeUrl } from '../ui/routes';

export const MCP_ENABLED = 'mcp_enabled';
export const MCP_ALLOW_CUSTOMER_REPLIES = 'mcp_allow_customer_replies';
export const MCP_ALLOW_TICKET_UPDATES = 'mcp_allow_ticket_updates';

/** Prefix of the names of the tokens made on the "AI assistants" page. */
export const MCP_TOKEN_NAME_PREFIX = 'MCP: ';

export interface McpSettingValues {
  mcp_enabled: boolean;
  mcp_allow_customer_replies: boolean;
  mcp_allow_ticket_updates: boolean;
}

function flag(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (text === '') return undefined;
  return ['1', 'true', 'yes', 'on'].includes(text);
}

/**
 * The MCP server's admin settings (Admin > Settings > MCP server), read from
 * the settings table with the `mcp` module options, then the environment, as
 * the fallback until an admin saves them. Every setting is off-safe: an
 * install that cannot read the settings table gets the fallbacks.
 */
@Injectable()
export class McpSettings {
  constructor(
    private readonly settings: SettingsService,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  async enabled(): Promise<boolean> {
    return this.bool(
      MCP_ENABLED,
      this.options.mcp?.enabled ?? flag(process.env.ESCALATED_MCP_ENABLED) ?? false,
    );
  }

  async allowCustomerReplies(): Promise<boolean> {
    return this.bool(
      MCP_ALLOW_CUSTOMER_REPLIES,
      this.options.mcp?.allowCustomerReplies ??
        flag(process.env.ESCALATED_MCP_ALLOW_CUSTOMER_REPLIES) ??
        false,
    );
  }

  async allowTicketUpdates(): Promise<boolean> {
    return this.bool(
      MCP_ALLOW_TICKET_UPDATES,
      this.options.mcp?.allowTicketUpdates ??
        flag(process.env.ESCALATED_MCP_ALLOW_TICKET_UPDATES) ??
        true,
    );
  }

  async all(): Promise<McpSettingValues> {
    return {
      mcp_enabled: await this.enabled(),
      mcp_allow_customer_replies: await this.allowCustomerReplies(),
      mcp_allow_ticket_updates: await this.allowTicketUpdates(),
    };
  }

  async save(values: Partial<McpSettingValues>): Promise<void> {
    for (const key of [MCP_ENABLED, MCP_ALLOW_CUSTOMER_REPLIES, MCP_ALLOW_TICKET_UPDATES]) {
      const value = values[key as keyof McpSettingValues];
      if (typeof value === 'boolean') {
        await this.settings.set(key, value ? 'true' : 'false', 'boolean', 'mcp');
      }
    }
  }

  /**
   * The endpoint URL an MCP client connects to: `appUrl`, else the origin the
   * request came in on, then `/escalated/api/v1/mcp`.
   */
  endpointUrl(request?: any): string {
    return `${this.origin(request)}${routeUrl('escalated.api.mcp')}`;
  }

  /** `appUrl`, else the scheme and host of the request. */
  origin(request?: any): string {
    const configured = (this.options.appUrl ?? '').replace(/\/+$/, '');
    if (configured) return configured;
    const host = request?.headers?.host;
    if (!host) return '';
    const protocol =
      request?.protocol ??
      (request?.socket?.encrypted || request?.connection?.encrypted ? 'https' : 'http');
    return `${protocol}://${host}`;
  }

  private async bool(key: string, fallback: boolean): Promise<boolean> {
    try {
      const stored = await this.settings.get(key);
      return flag(stored) ?? fallback;
    } catch {
      // The settings table may not exist yet.
      return fallback;
    }
  }
}
