import { createVerify } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';

/*
 * Amazon SNS message signatures.
 *
 * SES delivers inbound mail through an SNS topic, and agent replies by email
 * trust the SES receipt verdicts (SPF, DKIM, DMARC) inside the notification.
 * Those verdicts are only worth something when the notification really came
 * from AWS, so every SNS request is checked against the certificate AWS
 * publishes at its SigningCertURL (SignatureVersion 1, SHA1, or 2, SHA256).
 *
 * https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html
 */

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_CACHED_CERTIFICATES = 20;
const MAX_CERTIFICATE_BYTES = 64 * 1024;

/** An https URL on an Amazon SNS host: sns.<region>.amazonaws.com (or .com.cn). */
export function isSnsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      url.port === '' &&
      /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(url.hostname)
    );
  } catch {
    return false;
  }
}

/** A SigningCertURL: an Amazon SNS URL naming a .pem file. */
export function isSnsCertificateUrl(value: unknown): value is string {
  return isSnsUrl(value) && new URL(value).pathname.endsWith('.pem');
}

const NOTIFICATION_FIELDS = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'];
const SUBSCRIPTION_FIELDS = [
  'Message',
  'MessageId',
  'SubscribeURL',
  'Timestamp',
  'Token',
  'TopicArn',
  'Type',
];

/** The string SNS signs: "Name\nvalue\n" for each field present, in this order. */
export function snsStringToSign(envelope: Record<string, unknown>): string {
  const fields = envelope.Type === 'Notification' ? NOTIFICATION_FIELDS : SUBSCRIPTION_FIELDS;
  return fields
    .filter((field) => envelope[field] !== undefined && envelope[field] !== null)
    .map((field) => `${field}\n${String(envelope[field])}\n`)
    .join('');
}

/**
 * Verifies SNS envelopes. The certificate fetch is https only, to an Amazon
 * SNS host, follows no redirect and times out after 10 seconds; certificates
 * are cached by URL.
 */
@Injectable()
export class SnsSignatureVerifier {
  private readonly logger = new Logger('EscalatedSnsSignature');
  private readonly certificates = new Map<string, string>();

  /**
   * Whether the envelope (an object, or its JSON text) carries a valid
   * signature from the certificate at its SigningCertURL. False for anything
   * missing, malformed or unreachable.
   */
  async verify(payload: unknown): Promise<boolean> {
    let envelope = payload;
    if (typeof envelope === 'string') {
      try {
        envelope = JSON.parse(envelope);
      } catch {
        return false;
      }
    }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return false;
    const body = envelope as Record<string, unknown>;

    const certUrl = body.SigningCertURL;
    if (!isSnsCertificateUrl(certUrl) || typeof body.Signature !== 'string') return false;

    const version = String(body.SignatureVersion ?? '1');
    const algorithm = version === '2' ? 'RSA-SHA256' : version === '1' ? 'RSA-SHA1' : null;
    if (!algorithm) return false;

    try {
      let certificate = this.certificates.get(certUrl);
      if (certificate === undefined) {
        certificate = await this.fetchCertificate(certUrl);
        if (this.certificates.size >= MAX_CACHED_CERTIFICATES) this.certificates.clear();
        this.certificates.set(certUrl, certificate);
      }
      const verifier = createVerify(algorithm);
      verifier.update(snsStringToSign(body), 'utf8');
      return verifier.verify(certificate, Buffer.from(body.Signature, 'base64'));
    } catch (error) {
      this.logger.warn(`SNS signature could not be checked: ${(error as Error)?.message}`);
      return false;
    }
  }

  /** The PEM at an SNS SigningCertURL. Tests replace this. */
  protected async fetchCertificate(url: string): Promise<string> {
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`certificate request answered ${response.status}`);
    const text = await response.text();
    if (text.length > MAX_CERTIFICATE_BYTES) throw new Error('certificate is too large');
    return text;
  }
}
