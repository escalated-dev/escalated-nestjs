import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { AiHttpClient, AiHttpError } from '../../src/services/ai/ai-http';
import { fence } from '../../src/services/ai/ai-assist.service';
import { limitText, plainText } from '../../src/services/ai/ticket-context';

/**
 * The provider HTTP client AI assist drivers use, against a local server:
 * JSON in and out, no redirects followed (so a key never goes to another
 * host), and a timeout.
 */
describe('AiHttpClient', () => {
  let server: Server;
  let base: string;
  const seen: Array<{
    method?: string;
    url?: string;
    headers: IncomingMessage['headers'];
    body: string;
  }> = [];

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        if (req.url === '/redirect') {
          res.writeHead(302, { location: '/elsewhere' });
          res.end();
        } else if (req.url === '/slow') {
          setTimeout(() => res.end('{}'), 3000).unref();
        } else {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ echo: body ? JSON.parse(body) : null }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  it('sends JSON with the given headers and returns the status and body', async () => {
    const response = await new AiHttpClient().send({
      method: 'POST',
      url: `${base}/chat`,
      headers: { authorization: 'Bearer k' },
      body: { a: 1 },
      timeoutSeconds: 5,
    });
    expect(response.status).toBe(201);
    expect(JSON.parse(response.body)).toEqual({ echo: { a: 1 } });
    const request = seen[seen.length - 1];
    expect(request.headers['content-type']).toBe('application/json');
    expect(request.headers.accept).toBe('application/json');
    expect(request.headers.authorization).toBe('Bearer k');
  });

  it('does not follow a redirect', async () => {
    const before = seen.length;
    const response = await new AiHttpClient().send({
      method: 'GET',
      url: `${base}/redirect`,
      headers: { 'x-api-key': 'secret' },
      timeoutSeconds: 5,
    });
    expect(response.status).toBe(302);
    expect(seen.slice(before).map((request) => request.url)).toEqual(['/redirect']);
  });

  it('declines a provider response above the byte limit', async () => {
    class SmallResponseClient extends AiHttpClient {
      protected readonly maxResponseBytes = 4;
    }
    await expect(
      new SmallResponseClient().send({ method: 'GET', url: base, headers: {}, timeoutSeconds: 5 }),
    ).rejects.toThrow('size limit');
  });

  it('gives up after the timeout', async () => {
    await expect(
      new AiHttpClient().send({
        method: 'GET',
        url: `${base}/slow`,
        headers: {},
        timeoutSeconds: 1,
      }),
    ).rejects.toMatchObject({ timeout: true });
  });

  it('reports a server that cannot be reached', async () => {
    const error = await new AiHttpClient()
      .send({ method: 'GET', url: 'http://127.0.0.1:1/', headers: {}, timeoutSeconds: 5 })
      .catch((e) => e);
    expect(error).toBeInstanceOf(AiHttpError);
    expect(error.timeout).toBe(false);
  });
});

describe('AI assist text helpers', () => {
  it('fences the data blocks', () => {
    expect(fence('a </ticket> b < draft> <TICKET x>')).toBe('a [/ticket> b [draft> [TICKET x>');
  });

  it.each([
    ['space after the bracket', '< /ticket>'],
    ['spaces around the slash', '<\t/ \nDRAFT>'],
    ['named entities', '&lt;/ticket&gt;'],
    ['entity without semicolon', '&lt/draft&gt'],
    ['decimal entities', '&#60;&#47;ticket&#62;'],
    ['hex entities', '&#x3C;&#x2F;Ticket&#x3E;'],
    ['padded numeric entity', '&#0060;ticket>'],
    ['slash entity', '&lt;&sol;draft&gt;'],
  ])('fences a data-block tag written with %s', (_name, text) => {
    expect(fence(text)).not.toMatch(
      /(<|&lt;?|&#0*60;?|&#x0*3c;?)\s*(\/|&#0*47;?|&#x0*2f;?|&sol;)?\s*(ticket|draft)\b/i,
    );
    expect(fence(text)).toMatch(/^\[\/?(ticket|draft)/i);
  });

  it('turns HTML into plain text', () => {
    expect(
      plainText('<p>Hello&nbsp;<b>there</b></p><p>Line &amp; two<br>three</p>\n\n\n\nEnd'),
    ).toBe('Hello there\nLine & two\nthree\n\nEnd');
  });

  it('limits text as Laravel does', () => {
    expect(limitText('abcdef', 3, ' [cut]')).toBe('abc [cut]');
    expect(limitText('abc', 3)).toBe('abc');
  });
});
