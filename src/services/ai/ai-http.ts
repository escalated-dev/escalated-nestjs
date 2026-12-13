import { Injectable } from '@nestjs/common';

/** One provider request: always JSON, never following a redirect. */
export interface AiHttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  /** Sent as JSON when given. */
  body?: unknown;
  /** Seconds before the request is given up. */
  timeoutSeconds: number;
}

/** What came back: the status and the raw body. */
export interface AiHttpResponse {
  status: number;
  body: string;
}

/** The request did not complete: `timeout` when it ran out of time. */
export class AiHttpError extends Error {
  constructor(
    message: string,
    readonly timeout: boolean,
  ) {
    super(message);
  }
}

/**
 * The HTTP client AI assist drivers use: Node's global `fetch`, with a
 * timeout (`AbortSignal.timeout`) and `redirect: 'manual'`, so a provider
 * cannot bounce a request (and its API key) somewhere else. Tests replace
 * this provider with a fake; nothing here knows any provider.
 */
@Injectable()
export class AiHttpClient {
  protected readonly maxResponseBytes: number = 8 * 1024 * 1024;

  async send(request: AiHttpRequest): Promise<AiHttpResponse> {
    let response: Response;
    try {
      response = await fetch(request.url, {
        method: request.method,
        headers: {
          accept: 'application/json',
          ...(request.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...request.headers,
        },
        body: request.body !== undefined ? JSON.stringify(request.body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, request.timeoutSeconds) * 1000),
      });
    } catch (error) {
      const name = (error as Error)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new AiHttpError('timed out', true);
      }
      const cause = (error as { cause?: { message?: string; code?: string } })?.cause;
      throw new AiHttpError(
        String(cause?.message || cause?.code || (error as Error)?.message || 'network error'),
        false,
      );
    }
    let body = '';
    try {
      body = await readProviderBody(response, this.maxResponseBytes);
    } catch (error) {
      if (error instanceof AiHttpError) throw error;
      const name = (error as Error)?.name;
      throw new AiHttpError(
        name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'the answer was cut off',
        name === 'TimeoutError' || name === 'AbortError',
      );
    }
    return { status: response.status, body };
  }
}

async function readProviderBody(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new AiHttpError('The provider response exceeded the size limit.', false);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
