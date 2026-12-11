import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  Inject,
  NotFoundException,
  Optional,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import { AiConnection } from '../../entities/ai-connection.entity';
import { AiRequest } from '../../entities/ai-request.entity';
import { EscalatedAdminGuard } from '../../guards/escalated-route.guard';
import { AiAssistService, UNREADABLE_KEY_MESSAGE } from '../../services/ai/ai-assist.service';
import {
  AI_DRIVERS,
  AiDrivers,
  AiProviderError,
  type AiEndpoint,
} from '../../services/ai/ai-drivers';
import { AiSecrets } from '../../services/ai/ai-secrets';
import { AiSettings, type AiSettingValues } from '../../services/ai/ai-settings';
import { back, inertia } from '../../ui/inertia';
import { BrowserFormGuard, EscalatedUi, UiValidationException } from '../../ui/inertia.interceptor';
import { wantsPage } from '../../ui/request';
import { routeUrl } from '../../ui/routes';
import { UiDataService } from '../../ui/ui-data.service';

export const AI_USAGE_LIMIT = 100;

const KEY_AGAIN = 'Enter the API key again when you change the server it is sent to.';
const NO_SECRET =
  'Set ai.secret (or ESCALATED_AI_SECRET) on the server before saving an API key, so it can be stored encrypted.';

const BOOLEAN_SETTINGS = [
  'ai_enabled',
  'ai_feature_suggest_reply',
  'ai_feature_summarize',
  'ai_feature_rewrite',
  'ai_include_internal_notes',
  'ai_include_customer_email',
  'ai_knowledge_base',
  'ai_log_content',
] as const;

/** The placeholder a page may post back for a stored key (escalated-laravel's SecretMask). */
function isMasked(value: unknown): boolean {
  return typeof value === 'string' && value !== '' && /^.{0,3}\*{3,}$/.test(value);
}

function present(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key);
}

function filled(value: unknown): boolean {
  return value !== undefined && value !== null && String(value).trim() !== '';
}

/** Laravel's `boolean` rule: true, false, 1, 0, "1", "0", "true", "false". */
function asBoolean(value: unknown): boolean | undefined {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return undefined;
}

function asInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '';
  } catch {
    return false;
  }
}

/** scheme://host:port, the server a key is sent to. */
function server(url: string | null | undefined): string {
  try {
    const parsed = new URL(String(url ?? ''));
    return `${parsed.protocol}//${parsed.hostname}:${parsed.port}`.toLowerCase();
  } catch {
    return String(url ?? '').toLowerCase();
  }
}

/**
 * A saved key would go to a different server than it was saved for. A key is
 * never sent to a new server unless the admin types it again, so an admin who
 * cannot read the key cannot redirect it somewhere they can.
 */
function movesKey(from: string | null | undefined, to: string | null | undefined): boolean {
  return server(from) !== server(to);
}

/** The key the admin typed, or '' for "keep the stored key". */
function keyFrom(body: Record<string, unknown>): string {
  const key = typeof body.api_key === 'string' ? body.api_key.trim() : '';
  return isMasked(key) ? '' : key;
}

/**
 * Admin > Settings > AI assist (`Escalated/Admin/Settings/AiAssist`,
 * docs/ai-assist.md): the settings, the provider connections, "Test
 * connection", "Fetch models" and the usage log.
 *
 * API keys go in and never come out: the page sees `api_key_set` only, and a
 * blank (or masked) key on edit keeps the stored one. Settings and
 * connections are Inertia forms (redirect back with a flash); test, models
 * and usage answer JSON.
 */
@UseGuards(EscalatedAdminGuard, BrowserFormGuard)
@EscalatedUi()
@Controller('escalated/admin/settings/ai')
export class AiAssistSettingsController {
  constructor(
    private readonly settings: AiSettings,
    private readonly drivers: AiDrivers,
    private readonly secrets: AiSecrets,
    private readonly assist: AiAssistService,
    private readonly ui: UiDataService,
    @InjectRepository(AiConnection) private readonly connections: Repository<AiConnection>,
    @InjectRepository(AiRequest) private readonly requests: Repository<AiRequest>,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  @Get()
  async index(@Req() req: any) {
    const props = {
      settings: await this.settings.all(),
      connections: (await this.connections.find({ order: { id: 'ASC' } })).map((connection) =>
        this.adminRow(connection),
      ),
      drivers: [...AI_DRIVERS],
      usage: await this.usageRows(),
    };
    return wantsPage(this.options, req)
      ? inertia('Escalated/Admin/Settings/AiAssist', props)
      : props;
  }

  @Post()
  @HttpCode(200)
  async update(@Body() body: any, @Req() req: any) {
    const input: Record<string, unknown> = body && typeof body === 'object' ? body : {};
    const errors: Record<string, string> = {};
    const values: Partial<Record<keyof AiSettingValues, unknown>> = {};

    for (const key of BOOLEAN_SETTINGS) {
      if (!present(input, key)) continue;
      const value = asBoolean(input[key]);
      if (value === undefined) errors[key] = `The ${key} field must be true or false.`;
      else values[key] = value;
    }

    if (present(input, 'ai_default_connection_id')) {
      const raw = input.ai_default_connection_id;
      if (raw === null || raw === '') values.ai_default_connection_id = null;
      else if (asInteger(raw) === undefined) {
        errors.ai_default_connection_id = 'The ai_default_connection_id field must be an integer.';
      } else values.ai_default_connection_id = asInteger(raw);
    }

    if (present(input, 'ai_instructions')) {
      const raw = input.ai_instructions as string | null;
      if (raw !== null && typeof raw !== 'string') {
        errors.ai_instructions = 'The ai_instructions field must be a string.';
      } else if (raw && Array.from(raw).length > 5000) {
        errors.ai_instructions =
          'The ai_instructions field must not be greater than 5000 characters.';
      } else values.ai_instructions = raw ?? '';
    }

    const ranges: Array<[keyof AiSettingValues, 'int' | 'number', number, number]> = [
      ['ai_max_output_tokens', 'int', 50, 32000],
      ['ai_temperature', 'number', 0, 2],
      ['ai_requests_per_minute', 'int', 1, 600],
    ];
    for (const [key, type, min, max] of ranges) {
      if (!present(input, key)) continue;
      const value = type === 'int' ? asInteger(input[key]) : asNumber(input[key]);
      if (value === undefined) {
        errors[key] = `The ${key} field must be ${type === 'int' ? 'an integer' : 'a number'}.`;
      } else if (value < min || value > max) {
        errors[key] = `The ${key} field must be between ${min} and ${max}.`;
      } else values[key] = value;
    }

    if (Object.keys(errors).length) throw new UiValidationException(errors);

    if (
      values.ai_default_connection_id != null &&
      !(await this.connections.exists({ where: { id: values.ai_default_connection_id as number } }))
    ) {
      throw new UiValidationException({
        ai_default_connection_id: 'Choose one of the connections below.',
      });
    }
    if (values.ai_enabled && !(await this.connections.exists({ where: { isActive: true } }))) {
      throw new UiValidationException({
        ai_enabled: 'Add an active connection before turning AI assist on.',
      });
    }

    await this.settings.save(values);
    return this.done(req, 'AI assist settings updated.');
  }

  @Post('connections')
  @HttpCode(200)
  async storeConnection(@Body() body: any, @Req() req: any) {
    const input: Record<string, unknown> = body && typeof body === 'object' ? body : {};
    const data = this.validateConnection(input);
    const key = keyFrom(input);
    const connection = this.connections.create({ ...data, apiKey: key ? this.seal(key) : null });
    await this.connections.save(connection);
    return this.done(req, 'Connection added.', { connection: this.adminRow(connection) });
  }

  @Put('connections/:connection')
  @HttpCode(200)
  async updateConnection(
    @Param('connection', ParseIntPipe) id: number,
    @Body() body: any,
    @Req() req: any,
  ) {
    const connection = await this.find(id);
    const input: Record<string, unknown> = body && typeof body === 'object' ? body : {};
    const savedBaseUrl = connection.baseUrl;
    const data = this.validateConnection(input);
    const key = keyFrom(input);

    if (asBoolean(input.clear_api_key) === true) {
      connection.apiKey = null;
    } else if (key !== '') {
      connection.apiKey = this.seal(key);
    } else if (connection.apiKey && movesKey(savedBaseUrl, data.baseUrl)) {
      throw new UiValidationException({ api_key: KEY_AGAIN });
    }

    Object.assign(connection, data);
    await this.connections.save(connection);
    return this.done(req, 'Connection updated.', { connection: this.adminRow(connection) });
  }

  @Delete('connections/:connection')
  @HttpCode(200)
  async destroyConnection(@Param('connection', ParseIntPipe) id: number, @Req() req: any) {
    const connection = await this.find(id);
    if ((await this.settings.get('ai_default_connection_id')) === connection.id) {
      await this.settings.save({ ai_default_connection_id: null });
    }
    await this.connections.remove(connection);
    return this.done(req, 'Connection deleted.');
  }

  /**
   * Sends a one-line prompt. Takes a saved connection (`connection_id`), the
   * form's unsaved fields, or both (a blank key then uses the saved one).
   * Not written to the usage log.
   */
  @Post('test')
  @HttpCode(200)
  async test(@Body() body: any) {
    const endpoint = await this.endpointFromRequest(body ?? {}, true);
    const started = Date.now();
    try {
      const result = await this.drivers.complete(
        endpoint,
        'You are checking that an API connection works. Answer with the single word OK.',
        'Reply with OK.',
        Math.max(16, Math.min(200, await this.settings.get('ai_max_output_tokens'))),
        await this.settings.get('ai_temperature'),
      );
      return {
        ok: true,
        message: `Connected. The model answered in ${Date.now() - started} ms.`,
        model: result.model ?? endpoint.model,
      };
    } catch (error) {
      if (error instanceof AiProviderError) return { ok: false, message: error.message };
      throw error;
    }
  }

  /** GET {base}/models, for the "Fetch models" button. */
  @Post('models')
  @HttpCode(200)
  async models(@Body() body: any) {
    const endpoint = await this.endpointFromRequest(body ?? {}, false);
    try {
      return { models: await this.drivers.models(endpoint) };
    } catch (error) {
      if (error instanceof AiProviderError) {
        throw new HttpException({ message: error.message }, 422);
      }
      throw error;
    }
  }

  @Get('usage')
  async usage() {
    return { data: await this.usageRows() };
  }

  private done(req: any, message: string, json: Record<string, unknown> = {}) {
    return wantsPage(this.options, req)
      ? back(routeUrl('escalated.admin.settings.ai'), { success: message })
      : { message, ...json };
  }

  private async find(id: number): Promise<AiConnection> {
    const connection = await this.connections.findOne({ where: { id } });
    if (!connection) throw new NotFoundException('Connection not found');
    return connection;
  }

  private seal(key: string): string {
    if (!this.secrets.available()) throw new UiValidationException({ api_key: NO_SECRET });
    return this.secrets.seal(key);
  }

  /** A connection as the admin page lists it: never the key, only whether one is set. */
  private adminRow(connection: AiConnection) {
    return {
      id: connection.id,
      name: connection.name,
      driver: connection.driver,
      base_url: connection.baseUrl,
      model: connection.model,
      is_active: connection.isActive,
      api_key_set: !!connection.apiKey,
    };
  }

  /** The last 100 requests, newest first. Never the prompt or response text. */
  private async usageRows() {
    let rows: AiRequest[] = [];
    try {
      rows = await this.requests.find({ order: { id: 'DESC' }, take: AI_USAGE_LIMIT });
    } catch {
      return [];
    }
    const connectionIds = [
      ...new Set(rows.map((row) => row.aiConnectionId).filter((id): id is number => id != null)),
    ];
    const names = new Map(
      (connectionIds.length
        ? await this.connections.find({ where: { id: In(connectionIds) } })
        : []
      ).map((connection) => [connection.id, connection.name]),
    );
    const directory = await this.ui.directory(rows.map((row) => row.userId));

    return rows.map((row) => ({
      id: row.id,
      created_at: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      agent:
        row.userId != null ? (directory.get(String(row.userId))?.name ?? `#${row.userId}`) : null,
      feature: row.feature,
      connection: row.aiConnectionId != null ? (names.get(row.aiConnectionId) ?? null) : null,
      model: row.model,
      input_tokens: row.inputTokens,
      output_tokens: row.outputTokens,
      duration_ms: row.durationMs,
      status: row.status,
      error: row.error,
    }));
  }

  private validateConnection(input: Record<string, unknown>) {
    const errors: Record<string, string> = {};
    const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');

    const name = text('name').trim();
    if (name === '') errors.name = 'The name field is required.';
    else if (Array.from(name).length > 100) {
      errors.name = 'The name field must not be greater than 100 characters.';
    }

    const driver = text('driver');
    if (driver === '') errors.driver = 'The driver field is required.';
    else if (!(AI_DRIVERS as readonly string[]).includes(driver)) {
      errors.driver = 'The selected driver is invalid.';
    }

    const baseUrl = text('base_url').trim();
    if (baseUrl === '') errors.base_url = 'The base url field is required.';
    else if (baseUrl.length > 500 || !isHttpUrl(baseUrl)) {
      errors.base_url = 'The base url field must be a valid URL.';
    }

    if (input.api_key != null && typeof input.api_key !== 'string') {
      errors.api_key = 'The api key field must be a string.';
    } else if (typeof input.api_key === 'string' && input.api_key.length > 2000) {
      errors.api_key = 'The api key field must not be greater than 2000 characters.';
    }

    const model = text('model').trim();
    if (model === '') errors.model = 'The model field is required.';
    else if (Array.from(model).length > 200) {
      errors.model = 'The model field must not be greater than 200 characters.';
    }

    let isActive = true;
    if (present(input, 'is_active') && input.is_active !== null) {
      const value = asBoolean(input.is_active);
      if (value === undefined) errors.is_active = 'The is active field must be true or false.';
      else isActive = value;
    }

    if (Object.keys(errors).length) throw new UiValidationException(errors);
    return { name, driver, baseUrl: baseUrl.replace(/\/+$/, ''), model, isActive };
  }

  private async endpointFromRequest(
    input: Record<string, unknown>,
    requireModel: boolean,
  ): Promise<AiEndpoint> {
    const errors: Record<string, string> = {};
    const hasId = filled(input.connection_id);
    const id = hasId ? asInteger(input.connection_id) : undefined;
    if (hasId && id === undefined) {
      errors.connection_id = 'The connection id field must be an integer.';
    }
    const field = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');

    if (filled(input.driver)) {
      if (!(AI_DRIVERS as readonly string[]).includes(field('driver'))) {
        errors.driver = 'The selected driver is invalid.';
      }
    } else if (!hasId)
      errors.driver = 'The driver field is required when connection id is not present.';

    if (filled(input.base_url)) {
      const url = field('base_url').trim();
      if (url.length > 500 || !isHttpUrl(url))
        errors.base_url = 'The base url field must be a valid URL.';
    } else if (!hasId) {
      errors.base_url = 'The base url field is required when connection id is not present.';
    }

    if (typeof input.api_key === 'string' && input.api_key.length > 2000) {
      errors.api_key = 'The api key field must not be greater than 2000 characters.';
    }
    if (filled(input.model) && Array.from(field('model')).length > 200) {
      errors.model = 'The model field must not be greater than 200 characters.';
    } else if (requireModel && !hasId && !filled(input.model)) {
      errors.model = 'The model field is required when connection id is not present.';
    }
    if (Object.keys(errors).length) throw new UiValidationException(errors);

    const saved = id !== undefined ? await this.find(id) : null;
    const savedEndpoint = saved ? this.savedEndpoint(saved) : null;
    const endpoint: AiEndpoint = savedEndpoint
      ? { ...savedEndpoint }
      : { driver: '', baseUrl: '', model: '', apiKey: null };

    if (filled(input.driver)) endpoint.driver = field('driver').trim();
    if (filled(input.base_url)) endpoint.baseUrl = field('base_url').trim().replace(/\/+$/, '');
    if (filled(input.model)) endpoint.model = field('model').trim();

    const key = keyFrom(input);
    if (key !== '') {
      endpoint.apiKey = key;
    } else if (saved?.apiKey && movesKey(saved.baseUrl, endpoint.baseUrl)) {
      throw new HttpException({ message: KEY_AGAIN }, 422);
    } else if (saved?.apiKey && endpoint.apiKey === null) {
      throw new HttpException({ message: UNREADABLE_KEY_MESSAGE }, 422);
    }
    if (requireModel && endpoint.model.trim() === '') {
      throw new HttpException({ message: 'Enter a model first.' }, 422);
    }
    return endpoint;
  }

  /** A saved connection with its key opened, or a 422 when the key cannot be read. */
  private savedEndpoint(connection: AiConnection): AiEndpoint {
    try {
      return this.assist.endpoint(connection);
    } catch (error) {
      if (error instanceof AiProviderError) {
        // Typing the key again in the form replaces the unreadable one.
        return {
          driver: connection.driver,
          baseUrl: connection.baseUrl,
          model: connection.model,
          apiKey: null,
        };
      }
      throw error;
    }
  }
}
