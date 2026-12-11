import { Inject, Injectable, Optional } from '@nestjs/common';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import { AiHttpClient, AiHttpError, type AiHttpResponse } from './ai-http';
import { AiSettings } from './ai-settings';

export const AI_DRIVERS = ['openai_compatible', 'anthropic'] as const;
export type AiDriverName = (typeof AI_DRIVERS)[number];

/** A connection as a driver needs it: the API key in plain text, if any. */
export interface AiEndpoint {
  driver: string;
  baseUrl: string;
  model: string;
  apiKey: string | null;
}

/** What a provider returned for one completion. */
export interface AiResult {
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
  model: string | null;
}

/**
 * A provider call failed. The message is safe to show an agent or admin: the
 * provider's own error text (trimmed), or a plain description of a timeout
 * or unreadable answer. It never contains the API key.
 */
export class AiProviderError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

const TOKEN_LIMIT_MESSAGE =
  'The model used up the output token limit before answering. Raise "Max output tokens" in AI assist settings.';

const DAY_MS = 24 * 60 * 60 * 1000;

function parse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function at(value: unknown, path: Array<string | number>): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

function int(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return null;
}

function host(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function successful(response: AiHttpResponse): boolean {
  return response.status >= 200 && response.status < 300;
}

/**
 * The two provider wire formats AI assist speaks, sharing the HTTP call,
 * timeouts and error text: OpenAI Chat Completions at any base URL (OpenAI,
 * OpenRouter, Gemini's OpenAI endpoint, Mistral, Groq, DeepSeek, xAI, Azure
 * OpenAI, and local servers such as Ollama or LM Studio that need no key), and
 * Anthropic's Messages API. Mirrors escalated-laravel's drivers.
 */
@Injectable()
export class AiDrivers {
  /** driver|base_url|model of models that refused a temperature => until when. */
  private readonly noTemperature = new Map<string, number>();

  constructor(
    private readonly http: AiHttpClient,
    private readonly settings: AiSettings,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  /** One completion: a system prompt and one user message, no tools. */
  async complete(
    endpoint: AiEndpoint,
    system: string,
    user: string,
    maxTokens: number,
    temperature: number,
  ): Promise<AiResult> {
    if (endpoint.driver === 'openai_compatible') {
      return this.completeOpenAi(endpoint, system, user, maxTokens, temperature);
    }
    if (endpoint.driver === 'anthropic') {
      return this.completeAnthropic(endpoint, system, user, maxTokens, temperature);
    }
    throw new AiProviderError(`Unknown AI driver [${endpoint.driver}].`);
  }

  /** Model ids the provider lists, unique and sorted. */
  async models(endpoint: AiEndpoint): Promise<string[]> {
    if (endpoint.driver === 'openai_compatible') {
      const response = await this.send(endpoint, 'GET', this.openAiUrl(endpoint, 'models'));
      if (!successful(response)) throw this.failure(endpoint, response);
      const json = parse(response.body);
      return this.modelIds(at(json, ['data']) ?? at(json, ['models']));
    }
    if (endpoint.driver === 'anthropic') {
      const response = await this.send(
        endpoint,
        'GET',
        `${this.anthropicUrl(endpoint, 'models')}?limit=1000`,
      );
      if (!successful(response)) throw this.failure(endpoint, response);
      return this.modelIds(at(parse(response.body), ['data']));
    }
    throw new AiProviderError(`Unknown AI driver [${endpoint.driver}].`);
  }

  private async completeOpenAi(
    endpoint: AiEndpoint,
    system: string,
    user: string,
    maxTokens: number,
    temperature: number,
  ): Promise<AiResult> {
    const url = this.openAiUrl(endpoint, 'chat/completions');
    let tokensParameter =
      host(endpoint.baseUrl) === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens';
    let withTemperature = !this.temperatureUnsupported(endpoint);
    let swappedTokens = false;
    let response: AiHttpResponse | null = null;

    // At most one retry for each parameter a model may refuse.
    for (let attempt = 0; attempt < 3; attempt++) {
      const body: Record<string, unknown> = {
        model: endpoint.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        [tokensParameter]: maxTokens,
      };
      if (withTemperature) body.temperature = temperature;

      response = await this.send(endpoint, 'POST', url, body);
      if (successful(response)) return this.openAiResult(endpoint, parse(response.body));

      if (withTemperature && this.refusesTemperature(response)) {
        withTemperature = false;
        this.rememberTemperatureUnsupported(endpoint);
        continue;
      }
      if (
        !swappedTokens &&
        response.status === 400 &&
        response.body.includes('max_completion_tokens')
      ) {
        tokensParameter = tokensParameter === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
        swappedTokens = true;
        continue;
      }
      throw this.failure(endpoint, response);
    }
    throw this.failure(endpoint, response!);
  }

  private async completeAnthropic(
    endpoint: AiEndpoint,
    system: string,
    user: string,
    maxTokens: number,
    temperature: number,
  ): Promise<AiResult> {
    const url = this.anthropicUrl(endpoint, 'messages');
    let withTemperature = !this.temperatureUnsupported(endpoint);
    let response: AiHttpResponse | null = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      const body: Record<string, unknown> = {
        model: endpoint.model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: user }],
      };
      if (withTemperature) body.temperature = temperature;

      response = await this.send(endpoint, 'POST', url, body);
      if (successful(response)) return this.anthropicResult(parse(response.body));

      if (withTemperature && this.refusesTemperature(response)) {
        withTemperature = false;
        this.rememberTemperatureUnsupported(endpoint);
        continue;
      }
      throw this.failure(endpoint, response);
    }
    throw this.failure(endpoint, response!);
  }

  private openAiResult(endpoint: AiEndpoint, json: unknown): AiResult {
    const message = at(json, ['choices', 0, 'message']);
    let content = at(message, ['content']);
    if (Array.isArray(content)) {
      content = content
        .map((part) =>
          part && typeof part === 'object'
            ? String((part as { text?: unknown }).text ?? '')
            : typeof part === 'string'
              ? part
              : '',
        )
        .join('');
    }
    const text = (typeof content === 'string' ? content : '').trim();

    if (text === '') {
      const refusal = at(message, ['refusal']);
      if (typeof refusal === 'string' && refusal !== '') {
        throw new AiProviderError(this.clean(endpoint, `The model declined: ${refusal}`));
      }
      throw new AiProviderError(
        at(json, ['choices', 0, 'finish_reason']) === 'length'
          ? TOKEN_LIMIT_MESSAGE
          : 'The provider returned an empty answer.',
      );
    }

    const model = at(json, ['model']);
    return {
      text,
      inputTokens: int(at(json, ['usage', 'prompt_tokens'])),
      outputTokens: int(at(json, ['usage', 'completion_tokens'])),
      model: typeof model === 'string' ? model : null,
    };
  }

  private anthropicResult(json: unknown): AiResult {
    // Thinking blocks and any other non-text blocks are skipped.
    const blocks = at(json, ['content']);
    const text = (Array.isArray(blocks) ? blocks : [])
      .filter((block) => block && typeof block === 'object' && block.type === 'text')
      .map((block) => String(block.text ?? ''))
      .join('')
      .trim();

    if (text === '') {
      const stop = at(json, ['stop_reason']);
      throw new AiProviderError(
        stop === 'refusal'
          ? 'The model declined to answer this request.'
          : stop === 'max_tokens'
            ? TOKEN_LIMIT_MESSAGE
            : 'The provider returned an empty answer.',
      );
    }

    const model = at(json, ['model']);
    return {
      text,
      inputTokens: int(at(json, ['usage', 'input_tokens'])),
      outputTokens: int(at(json, ['usage', 'output_tokens'])),
      model: typeof model === 'string' ? model : null,
    };
  }

  private openAiUrl(endpoint: AiEndpoint, path: string): string {
    return `${endpoint.baseUrl.replace(/\/+$/, '')}/${path}`;
  }

  private anthropicUrl(endpoint: AiEndpoint, path: string): string {
    const base = (endpoint.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
    return `${base.endsWith('/v1') ? base : `${base}/v1`}/${path}`;
  }

  private headers(endpoint: AiEndpoint): Record<string, string> {
    const key = endpoint.apiKey ?? '';
    if (endpoint.driver === 'anthropic') {
      return { 'anthropic-version': '2023-06-01', ...(key !== '' ? { 'x-api-key': key } : {}) };
    }

    const headers: Record<string, string> = {};
    const name = host(endpoint.baseUrl);
    if (key !== '') {
      headers.authorization = `Bearer ${key}`;
      // Azure OpenAI authenticates with api-key instead.
      if (name.endsWith('.openai.azure.com')) headers['api-key'] = key;
    }
    // OpenRouter attributes requests to the app that sends them.
    if (name === 'openrouter.ai') {
      if (this.options.appUrl) headers['http-referer'] = this.options.appUrl;
      headers['x-title'] = this.options.appName || 'Escalated';
    }
    return headers;
  }

  private async send(
    endpoint: AiEndpoint,
    method: 'GET' | 'POST',
    url: string,
    body?: unknown,
  ): Promise<AiHttpResponse> {
    const seconds = this.settings.timeoutSeconds();
    try {
      return await this.http.send({
        method,
        url,
        headers: this.headers(endpoint),
        body,
        timeoutSeconds: seconds,
      });
    } catch (error) {
      const message =
        error instanceof AiHttpError && error.timeout
          ? `The provider did not answer within ${seconds} seconds.`
          : `Could not connect to the provider: ${(error as Error)?.message ?? 'network error'}`;
      throw new AiProviderError(this.clean(endpoint, message));
    }
  }

  /** The provider's own error text, or a plain description of the status. */
  private errorMessage(endpoint: AiEndpoint, response: AiHttpResponse): string {
    const json = parse(response.body);
    if (json && typeof json === 'object') {
      const first = Array.isArray(json) && json[0] && typeof json[0] === 'object' ? json[0] : json;
      const candidates = [
        at(first, ['error', 'message']),
        at(first, ['error']),
        at(first, ['message']),
        at(first, ['detail']),
        at(first, ['detail', 0, 'msg']),
      ];
      for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim() !== '') {
          return this.clean(
            endpoint,
            `The provider answered ${response.status}: ${candidate.trim()}`,
          );
        }
      }
    }

    switch (response.status) {
      case 401:
      case 403:
        return `The provider refused the API key (${response.status}).`;
      case 404:
        return 'The provider answered 404. Check the base URL and the model name.';
      case 429:
        return 'The provider is rate limiting this key (429). Try again shortly.';
      default:
        return `The provider answered ${response.status}.`;
    }
  }

  /** Shortens provider text and makes sure the key can never be echoed back. */
  private clean(endpoint: AiEndpoint, message: string): string {
    const key = endpoint.apiKey ?? '';
    let text = key !== '' ? message.split(key).join('[api key]') : message;
    text = text.replace(/\s+/gu, ' ');
    const chars = Array.from(text);
    return chars.length <= 300 ? text : `${chars.slice(0, 300).join('').trimEnd()}...`;
  }

  private failure(endpoint: AiEndpoint, response: AiHttpResponse): AiProviderError {
    return new AiProviderError(this.errorMessage(endpoint, response), response.status);
  }

  /**
   * Some models refuse a `temperature` (reasoning models, the newest Claude
   * models). After one refusal the model is remembered for a day in this
   * process, so later requests skip the parameter instead of failing first.
   */
  private temperatureUnsupported(endpoint: AiEndpoint): boolean {
    const key = this.temperatureKey(endpoint);
    const until = this.noTemperature.get(key);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.noTemperature.delete(key);
    return false;
  }

  private rememberTemperatureUnsupported(endpoint: AiEndpoint): void {
    if (this.noTemperature.size > 1000) this.noTemperature.clear();
    this.noTemperature.set(this.temperatureKey(endpoint), Date.now() + DAY_MS);
  }

  private refusesTemperature(response: AiHttpResponse): boolean {
    return response.status === 400 && response.body.toLowerCase().includes('temperature');
  }

  private temperatureKey(endpoint: AiEndpoint): string {
    return `${endpoint.driver}|${endpoint.baseUrl}|${endpoint.model}`;
  }

  private modelIds(data: unknown): string[] {
    const ids = new Set<string>();
    for (const model of Array.isArray(data) ? data : []) {
      const id = model && typeof model === 'object' ? (model as { id?: unknown }).id : null;
      if (typeof id === 'string' && id !== '') ids.add(id);
    }
    return [...ids].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }),
    );
  }
}
