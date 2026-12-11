import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import { AiConnection } from '../../entities/ai-connection.entity';
import { SettingsService } from '../settings.service';

export const AI_FEATURES = ['suggest_reply', 'summarize', 'rewrite'] as const;
export type AiFeature = (typeof AI_FEATURES)[number];

type SettingType = 'bool' | 'int' | 'int_or_null' | 'float' | 'string';
type AiOptions = NonNullable<EscalatedModuleOptions['ai']>;

/**
 * Setting key => its type, its default and the `ai` module option that is
 * its fallback. The keys and defaults are escalated-laravel's, which every
 * backend shares (docs/ai-assist.md).
 */
export const AI_SETTING_KEYS: Record<string, [SettingType, unknown, keyof AiOptions]> = {
  ai_enabled: ['bool', false, 'enabled'],
  ai_default_connection_id: ['int_or_null', null, 'defaultConnectionId'],
  ai_feature_suggest_reply: ['bool', true, 'featureSuggestReply'],
  ai_feature_summarize: ['bool', true, 'featureSummarize'],
  ai_feature_rewrite: ['bool', true, 'featureRewrite'],
  ai_instructions: ['string', '', 'instructions'],
  ai_include_internal_notes: ['bool', false, 'includeInternalNotes'],
  ai_include_customer_email: ['bool', false, 'includeCustomerEmail'],
  ai_knowledge_base: ['bool', true, 'knowledgeBase'],
  ai_max_output_tokens: ['int', 800, 'maxOutputTokens'],
  ai_temperature: ['float', 0.3, 'temperature'],
  ai_requests_per_minute: ['int', 10, 'requestsPerMinute'],
  ai_log_content: ['bool', false, 'logContent'],
};

export interface AiSettingValues {
  ai_enabled: boolean;
  ai_default_connection_id: number | null;
  ai_feature_suggest_reply: boolean;
  ai_feature_summarize: boolean;
  ai_feature_rewrite: boolean;
  ai_instructions: string;
  ai_include_internal_notes: boolean;
  ai_include_customer_email: boolean;
  ai_knowledge_base: boolean;
  ai_max_output_tokens: number;
  ai_temperature: number;
  ai_requests_per_minute: number;
  ai_log_content: boolean;
}

/** The `ai` prop of `Escalated/Agent/TicketShow`. */
export interface AiPageProp {
  enabled: true;
  features: Record<AiFeature, boolean>;
}

function envFlag(name: string): boolean | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function typed(type: SettingType, value: unknown): unknown {
  switch (type) {
    case 'bool':
      return typeof value === 'boolean'
        ? value
        : ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
    case 'int': {
      const parsed = Number.parseInt(String(value), 10);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    case 'float': {
      const parsed = Number.parseFloat(String(value));
      return Number.isFinite(parsed) ? parsed : 0;
    }
    case 'int_or_null': {
      if (value === null || value === undefined || value === '') return null;
      const parsed = Number.parseInt(String(value), 10);
      return Number.isFinite(parsed) ? parsed : null;
    }
    default:
      return value == null ? '' : String(value);
  }
}

/**
 * AI assist settings (docs/ai-assist.md). Each `ai_*` setting lives in the
 * settings table (`escalated_settings`); until an admin saves one, the `ai`
 * module option is the fallback, then the default. An install that cannot
 * read the settings table gets the fallbacks, so AI assist stays off.
 */
@Injectable()
export class AiSettings {
  constructor(
    private readonly settings: SettingsService,
    @InjectRepository(AiConnection) private readonly connections: Repository<AiConnection>,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  private fallback(key: string): unknown {
    const [, defaultValue, option] = AI_SETTING_KEYS[key];
    const configured = this.options.ai?.[option];
    if (configured !== undefined) return configured;
    if (key === 'ai_enabled') return envFlag('ESCALATED_AI_ENABLED') ?? defaultValue;
    return defaultValue;
  }

  async get<K extends keyof AiSettingValues>(key: K): Promise<AiSettingValues[K]> {
    const entry = AI_SETTING_KEYS[key];
    if (!entry) throw new Error(`Unknown AI setting [${key}].`);
    let stored: string | null = null;
    try {
      stored = await this.settings.get(key);
    } catch {
      // The settings table may not exist yet.
    }
    return typed(entry[0], stored ?? this.fallback(key)) as AiSettingValues[K];
  }

  /** Every setting, typed, in the order the admin page lists them. */
  async all(): Promise<AiSettingValues> {
    const values: Record<string, unknown> = {};
    for (const key of Object.keys(AI_SETTING_KEYS)) {
      values[key] = await this.get(key as keyof AiSettingValues);
    }
    return values as unknown as AiSettingValues;
  }

  /** Saves known keys; others are ignored. Null is stored as ''. */
  async save(values: Partial<Record<keyof AiSettingValues, unknown>>): Promise<void> {
    for (const [key, value] of Object.entries(values)) {
      const entry = AI_SETTING_KEYS[key];
      if (!entry) continue;
      const type = entry[0] === 'bool' ? 'boolean' : entry[0] === 'string' ? 'string' : 'number';
      const stored =
        typeof value === 'boolean' ? String(value) : value == null ? '' : String(value);
      await this.settings.set(key, stored, value == null ? 'string' : type, 'ai');
    }
  }

  async enabled(): Promise<boolean> {
    return this.get('ai_enabled');
  }

  async featureEnabled(feature: string): Promise<boolean> {
    if (!(AI_FEATURES as readonly string[]).includes(feature)) return false;
    if (!(await this.enabled())) return false;
    return this.get(`ai_feature_${feature}` as keyof AiSettingValues) as Promise<boolean>;
  }

  /**
   * The connection every feature uses: the admin's default when it is
   * active, otherwise (no default chosen) the oldest active connection. A
   * default that was switched off is not replaced by another connection.
   */
  async connection(): Promise<AiConnection | null> {
    const id = await this.get('ai_default_connection_id');
    try {
      if (id !== null) return await this.connections.findOne({ where: { id, isActive: true } });
      return await this.connections.findOne({ where: { isActive: true }, order: { id: 'ASC' } });
    } catch {
      // The AI tables may not be migrated yet.
      return null;
    }
  }

  /** Seconds to wait for the provider (config only). */
  timeoutSeconds(): number {
    const configured = this.options.ai?.timeout ?? Number(process.env.ESCALATED_AI_TIMEOUT ?? 60);
    return Math.max(1, Math.floor(Number(configured) || 60));
  }

  /** Characters of ticket context sent at most (config only). */
  maxContextCharacters(): number {
    return Math.max(2000, Math.floor(Number(this.options.ai?.maxContextCharacters ?? 24000)));
  }

  /**
   * The agent ticket page's `ai` prop: null unless AI assist is on and has a
   * connection to use, so the page shows no AI controls otherwise.
   */
  async pageProp(): Promise<AiPageProp | null> {
    if (!(await this.enabled()) || !(await this.connection())) return null;
    const features = {} as Record<AiFeature, boolean>;
    for (const feature of AI_FEATURES) {
      features[feature] = (await this.get(
        `ai_feature_${feature}` as keyof AiSettingValues,
      )) as boolean;
    }
    return { enabled: true, features };
  }
}
