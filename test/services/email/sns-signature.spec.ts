import { createSign, generateKeyPairSync } from 'crypto';
import {
  isSnsCertificateUrl,
  isSnsUrl,
  snsStringToSign,
  SnsSignatureVerifier,
} from '../../../src/services/email/sns-signature';

const CERT_URL = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: otherKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

class FakeVerifier extends SnsSignatureVerifier {
  fetched: string[] = [];
  protected async fetchCertificate(url: string): Promise<string> {
    this.fetched.push(url);
    return PEM;
  }
}

function signed(
  envelope: Record<string, unknown>,
  version: '1' | '2' = '1',
  key = privateKey,
): Record<string, unknown> {
  const body = { ...envelope, SignatureVersion: version, SigningCertURL: CERT_URL };
  const signer = createSign(version === '2' ? 'RSA-SHA256' : 'RSA-SHA1');
  signer.update(snsStringToSign(body), 'utf8');
  return { ...body, Signature: signer.sign(key).toString('base64') };
}

const notification = {
  Type: 'Notification',
  MessageId: 'm-1',
  TopicArn: 'arn:aws:sns:us-east-1:123456789012:inbound',
  Subject: 'Amazon SES Email Receipt Notification',
  Message: JSON.stringify({ receipt: { dmarcVerdict: { status: 'PASS' } } }),
  Timestamp: '2026-12-11T10:00:00.000Z',
};

const confirmation = {
  Type: 'SubscriptionConfirmation',
  MessageId: 'm-2',
  Token: 'tok',
  TopicArn: 'arn:aws:sns:us-east-1:123456789012:inbound',
  Message: 'You have chosen to subscribe to the topic.',
  SubscribeURL:
    'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=arn&Token=tok',
  Timestamp: '2026-12-11T10:00:00.000Z',
};

describe('SNS signature verification', () => {
  it('accepts SignatureVersion 1 and 2 on notifications and subscription confirmations', async () => {
    const verifier = new FakeVerifier();
    expect(await verifier.verify(signed(notification, '1'))).toBe(true);
    expect(await verifier.verify(signed(notification, '2'))).toBe(true);
    expect(await verifier.verify(signed(confirmation, '1'))).toBe(true);
    expect(await verifier.verify(signed(confirmation, '2'))).toBe(true);
    // The JSON text SNS posts (text/plain) is read too.
    expect(await verifier.verify(JSON.stringify(signed(notification)))).toBe(true);
    // The certificate is fetched once and cached.
    expect(verifier.fetched).toEqual([CERT_URL]);
  });

  it('rejects a tampered message, another key, a missing signature or an unknown version', async () => {
    const verifier = new FakeVerifier();
    const good = signed(notification);
    expect(
      await verifier.verify({
        ...good,
        Message: JSON.stringify({ receipt: { dmarcVerdict: { status: 'PASS' } }, x: 1 }),
      }),
    ).toBe(false);
    expect(await verifier.verify(signed(notification, '1', otherKey))).toBe(false);
    expect(await verifier.verify({ ...good, Signature: undefined })).toBe(false);
    expect(await verifier.verify({ ...good, SignatureVersion: '3' })).toBe(false);
    expect(await verifier.verify({ ...notification })).toBe(false);
    expect(await verifier.verify('not json')).toBe(false);
    expect(await verifier.verify(null)).toBe(false);
  });

  it('never fetches a certificate from anywhere but an https Amazon SNS host', async () => {
    const verifier = new FakeVerifier();
    for (const url of [
      'http://sns.us-east-1.amazonaws.com/cert.pem',
      'https://sns.us-east-1.amazonaws.com.evil.com/cert.pem',
      'https://evil.com/sns.us-east-1.amazonaws.com/cert.pem',
      'https://sns.us-east-1.amazonaws.com@evil.com/cert.pem',
      'https://user@sns.us-east-1.amazonaws.com/cert.pem',
      'https://sns.us-east-1.amazonaws.com:8443/cert.pem',
      'https://s3.amazonaws.com/cert.pem',
      'https://sns.us-east-1.amazonaws.com/cert.txt',
    ]) {
      expect(await verifier.verify({ ...signed(notification), SigningCertURL: url })).toBe(false);
    }
    expect(verifier.fetched).toEqual([]);
  });

  it('recognises Amazon SNS URLs', () => {
    expect(isSnsUrl('https://sns.eu-west-1.amazonaws.com/?Action=x')).toBe(true);
    expect(isSnsUrl('https://sns.cn-north-1.amazonaws.com.cn/x')).toBe(true);
    expect(isSnsUrl('https://SNS.us-east-1.amazonaws.com/x')).toBe(true);
    expect(isSnsUrl('https://sns.amazonaws.com/x')).toBe(false);
    expect(isSnsUrl(undefined)).toBe(false);
    expect(isSnsCertificateUrl(CERT_URL)).toBe(true);
    expect(isSnsCertificateUrl('https://sns.us-east-1.amazonaws.com/x')).toBe(false);
  });
});
