import { createHash, createHmac } from 'node:crypto';

const limit = 40 * 1024 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const mac = (key: Buffer, value: string) => createHmac('sha256', key).update(value).digest();

interface Action {
  type?: string;
  bucketName?: string;
  objectKey?: string;
}

// Sign the exact request path. fetch normalizes dot segments, so reject those keys.
function sign(host: string, path: string, region: string) {
  const key = process.env.ESCALATED_SES_S3_KEY || process.env.AWS_ACCESS_KEY_ID;
  const secret = process.env.ESCALATED_SES_S3_SECRET || process.env.AWS_SECRET_ACCESS_KEY;
  const token = process.env.ESCALATED_SES_S3_SESSION_TOKEN || process.env.AWS_SESSION_TOKEN;
  if (!key || !secret) throw new Error('Missing SES S3 credentials');
  const timestamp = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const scope = [timestamp.slice(0, 8), region, 's3', 'aws4_request'];
  const headers: Record<string, string> = {
    'x-amz-content-sha256': hash(''),
    'x-amz-date': timestamp,
  };
  if (token) headers['x-amz-security-token'] = token;
  const names = ['host', ...Object.keys(headers)].join(';');
  const lines = Object.entries({ host, ...headers })
    .map(([name, value]) => name + ':' + value + '\n')
    .join('');
  const canonical = ['GET', path, '', lines, names, hash('')].join('\n');
  const input = ['AWS4-HMAC-SHA256', timestamp, scope.join('/'), hash(canonical)].join('\n');
  let signingKey: Buffer = Buffer.from('AWS4' + secret);
  for (const part of scope) signingKey = mac(signingKey, part);
  headers.authorization =
    'AWS4-HMAC-SHA256 Credential=' +
    key +
    '/' +
    scope.join('/') +
    ',SignedHeaders=' +
    names +
    ',Signature=' +
    mac(signingKey, input).toString('hex');
  return headers;
}

export async function readStoredSes(
  action: Action | undefined,
  verified: boolean,
): Promise<Buffer | undefined> {
  const bucket = process.env.ESCALATED_SES_S3_BUCKET;
  if (!bucket || action?.type !== 'S3' || action.bucketName !== bucket) return;
  if (!verified)
    throw new Error('SES S3 requires a verified notification on the configured SNS topic');
  const region =
    process.env.ESCALATED_SES_S3_REGION || process.env.ESCALATED_SES_REGION || 'us-east-1';
  const key = action.objectKey;
  if (
    !/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(bucket) ||
    !/^[a-z0-9-]+$/.test(region) ||
    typeof key !== 'string' ||
    !key ||
    key.split('/').some((s) => s === '.' || s === '..')
  )
    throw new Error('Invalid SES S3 location');
  const dotted = bucket.includes('.');
  const host = (dotted ? '' : bucket + '.') + 's3.' + region + '.amazonaws.com';
  const encoded = key
    .split('/')
    .map((part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
      ),
    )
    .join('/');
  const path = (dotted ? '/' + bucket : '') + '/' + encoded;
  const response = await fetch('https://' + host + path, {
    headers: { ...sign(host, path, region), 'accept-encoding': 'identity' },
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  const length = response.headers.get('content-length');
  if (response.status !== 200 || !response.body || (length !== null && Number(length) > limit)) {
    await response.body?.cancel();
    throw new Error('Unexpected SES S3 response');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('SES S3 message exceeds 40 MiB');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  if (size === 0 || (length !== null && Number(length) !== size))
    throw new Error('Empty or incomplete SES S3 message');
  return Buffer.concat(chunks, size);
}
