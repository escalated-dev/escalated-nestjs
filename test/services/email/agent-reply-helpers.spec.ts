import { createHmac } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  buildAgentReplyTo,
  buildReplyTo,
  isAgentReplyTo,
  verifyAgentReplyTo,
  verifyReplyTo,
} from '../../../src/services/email/message-id';
import {
  htmlToText,
  stripQuotedHtml,
  stripQuotedText,
} from '../../../src/services/email/quoted-reply';
import {
  RESULT_FAIL,
  RESULT_NOT_CONFIGURED,
  RESULT_PASS,
  evaluateSenderAuthentication,
  fromAuthenticationResults,
  fromSesReceipt,
  type SenderAuthenticationResult,
} from '../../../src/services/email/sender-authentication';
import {
  isAutoReply,
  recipientAddresses,
  type ParsedInboundEmail,
} from '../../../src/services/email/inbound-parser.interface';
import { extractNoteCommand } from '../../../src/services/email/agent-email-reply.service';
import { PostmarkInboundParser } from '../../../src/services/email/postmark-parser.service';
import { MailgunInboundParser } from '../../../src/services/email/mailgun-parser.service';
import { SESInboundParser } from '../../../src/services/email/ses-parser.service';

const fixture = (name: string) =>
  readFileSync(join(__dirname, '../../fixtures/email-replies', name), 'utf8');

const passes = (
  result: SenderAuthenticationResult | null,
  domain: string,
  trusted: string[] = [],
) => evaluateSenderAuthentication(result, domain, trusted) === RESULT_PASS;

function parsed(over: Partial<ParsedInboundEmail> = {}): ParsedInboundEmail {
  return {
    from: 'dana@example.com',
    fromName: null,
    to: 'support@d.test',
    subject: 'x',
    textBody: 'x',
    htmlBody: null,
    messageId: null,
    inReplyTo: null,
    references: [],
    ...over,
  };
}

describe('agent Reply-To address', () => {
  it('builds an address bound to the ticket and the user', () => {
    const address = buildAgentReplyTo(42, 7, 'secret', 'support.example.com');
    const mac = createHmac('sha256', 'secret').update('42|7|agent').digest('hex').slice(0, 16);

    expect(address).toBe(`reply+42.a7.${mac}@support.example.com`);
    expect(verifyAgentReplyTo(address, 'secret')).toEqual({ ticketId: 42, userId: '7' });
    expect(isAgentReplyTo(address)).toBe(true);
  });

  it.each([['9b2f3c1e-2d4a-4b8e-9f00-1a2b3c4d5e6f'], ['01HZX3M4N5P6Q7R8S9T0VWXYZA']])(
    'accepts UUID and ULID user ids and keeps their spelling (%s)',
    (userId) => {
      const address = buildAgentReplyTo(5, userId, 'secret', 'd.test');
      expect(verifyAgentReplyTo(address, 'secret')).toEqual({ ticketId: 5, userId });
    },
  );

  it('refuses a user id that cannot be written into an address', () => {
    expect(buildAgentReplyTo(5, 'a.b@c', 'secret', 'd.test')).toBeNull();
    expect(buildAgentReplyTo(5, 'x'.repeat(65), 'secret', 'd.test')).toBeNull();
  });

  it('rejects a tampered or re-pointed address', () => {
    const address = buildAgentReplyTo(42, 7, 'secret', 'd.test')!;
    const mac = address.split('@')[0].slice(-16);

    expect(verifyAgentReplyTo(`reply+42.a8.${mac}@d.test`, 'secret')).toBeNull();
    expect(verifyAgentReplyTo(`reply+43.a7.${mac}@d.test`, 'secret')).toBeNull();
    expect(verifyAgentReplyTo('reply+42.a7.0000000000000000@d.test', 'secret')).toBeNull();
    expect(verifyAgentReplyTo(address, 'other-secret')).toBeNull();
    expect(verifyAgentReplyTo(address, '')).toBeNull();
    // Shortened MACs are not accepted.
    expect(verifyAgentReplyTo(`reply+42.a7.${mac.slice(0, 8)}@d.test`, 'secret')).toBeNull();
  });

  it('accepts an upper-cased MAC, as some servers change case', () => {
    const address = buildAgentReplyTo(42, 7, 'secret', 'd.test')!;
    expect(verifyAgentReplyTo(address.toUpperCase(), 'secret')).toEqual({
      ticketId: 42,
      userId: '7',
    });
  });

  it('keeps the case of a user id: a changed id does not verify', () => {
    const address = buildAgentReplyTo(5, 'AbC', 'secret', 'd.test')!;
    expect(verifyAgentReplyTo(address.replace('.aAbC.', '.aabc.'), 'secret')).toBeNull();
  });

  it('keeps the requester format and the agent format apart', () => {
    const requester = buildReplyTo(42, 'secret', 'd.test');
    const agent = buildAgentReplyTo(42, 7, 'secret', 'd.test')!;

    expect(isAgentReplyTo(requester)).toBe(false);
    expect(verifyAgentReplyTo(requester, 'secret')).toBeNull();
    expect(verifyReplyTo(agent, 'secret')).toEqual({ ok: false });
    expect(verifyReplyTo(requester, 'secret')).toEqual({ ok: true, ticketId: 42 });
  });
});

describe('quoted history', () => {
  it.each([
    ['gmail.txt', "I've reset the printer queue. Can you try again and let me know?\n\nDana"],
    ['apple-ios.txt', 'Thanks, that fixed it.\n\nSent from my iPhone'],
    ['apple-macos.txt', "Will do, I'll send the label today."],
    ['outlook.txt', 'Hi Sam,\n\nThe replacement ships Monday.\n\nRegards,\nDana Agent'],
    ['outlook-original-message.txt', 'Approved, go ahead with the refund.'],
  ])('keeps only the new text of %s', (name, expected) => {
    expect(stripQuotedText(fixture(name))).toBe(expected);
  });

  it('cuts at the marker line alone, also quoted and translated', () => {
    expect(stripQuotedText('Sounds good.\n\n##- Reply above this line -##\nOld text')).toBe(
      'Sounds good.',
    );
    expect(stripQuotedText('Ja.\n> ##- Oberhalb dieser Zeile antworten -##\n> Alt')).toBe('Ja.');
  });

  it('leaves a body without quoted history unchanged', () => {
    const body = 'Line one\n\nOn second thought, keep it open.\nThanks';
    expect(stripQuotedText(body)).toBe(body);
  });

  it('keeps the whole body when nothing is above the quote, unless told not to', () => {
    const body =
      'On Tue, Dec 9, 2026 at 10:15 AM Acme <a@b.c> wrote:\n> old\n\nMy answer below the quote.';
    expect(stripQuotedText(body)).toBe(body);
    expect(stripQuotedText(body, false)).toBe('');
  });

  it.each([
    [
      'gmail.html',
      ['<b>Can you try again</b>', 'Dana'],
      ['gmail_quote', 'wrote:', 'Reply above this line', 'still smoking'],
    ],
    [
      'outlook.html',
      ['<i>Monday</i>', 'Dana'],
      ['From:', 'divRplyFwdMsg', 'Reply above this line', 'ESC-00042'],
    ],
    [
      'apple.html',
      ['<u>fixed</u>', 'Sent from my iPhone'],
      ['wrote:', 'blockquote', 'Reply above this line'],
    ],
  ])('keeps the formatting above the cut in %s', (name, kept, removed) => {
    const html = stripQuotedHtml(fixture(name));
    for (const fragment of kept) expect(html).toContain(fragment);
    for (const fragment of removed) expect(html).not.toContain(fragment);
  });

  it('returns an HTML reply with nothing above the quote whole, or empty when told to', () => {
    const html = '<blockquote type="cite">On Monday, A wrote:<br>old</blockquote>';
    expect(stripQuotedHtml(html)).toBe(html);
    expect(stripQuotedHtml(html, false)).toBe('');
  });

  it('turns an HTML reply into text', () => {
    expect(
      htmlToText(
        '<html><head><title>x</title><style>p{}</style></head><body><p>Hi &amp; thanks</p>' +
          '<div>Line one<br>Line&nbsp;two</div><script>alert(1)</script></body></html>',
      ),
    ).toBe('Hi & thanks\nLine one\nLine two');
  });

  it('handles deeply nested and unclosed markup without running out of stack', () => {
    const deep = '<div>'.repeat(20000) + 'New text' + '</div>'.repeat(20000);
    expect(htmlToText(stripQuotedHtml(deep + '<div class="gmail_quote">old</div>'))).toBe(
      'New text',
    );
    const unclosed = '<p>New text<div><span><blockquote type="cite">old';
    expect(htmlToText(stripQuotedHtml(unclosed, false))).toBe('New text');
  });
});

describe('#note', () => {
  it('turns a reply whose first non-empty line is #note into a note', () => {
    expect(extractNoteCommand('\n  #NOTE  \nChecked the logs.')).toEqual({
      body: 'Checked the logs.',
      isNote: true,
    });
  });

  it('leaves #note anywhere else alone', () => {
    expect(extractNoteCommand('Hello\n#note')).toEqual({ body: 'Hello\n#note', isNote: false });
    expect(extractNoteCommand('#notes on this')).toEqual({
      body: '#notes on this',
      isNote: false,
    });
  });
});

describe('sender authentication', () => {
  const GOOGLE_RESULTS =
    'mx.google.com; dkim=pass header.i=@example.com header.s=s1 header.b=abc; ' +
    'spf=pass (google.com: domain of dana@example.com designates 192.0.2.1 as permitted sender) smtp.mailfrom=dana@example.com; ' +
    'dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=example.com';

  it('parses an Authentication-Results header', () => {
    expect(fromAuthenticationResults(GOOGLE_RESULTS)).toEqual({
      source: 'authentication-results',
      authservId: 'mx.google.com',
      spf: 'pass',
      spfDomain: 'example.com',
      dkim: 'pass',
      dkimDomains: ['example.com'],
      dmarc: 'pass',
      dmarcDomain: 'example.com',
    });
  });

  it('passes when DMARC passes for the From domain', () => {
    const result = fromAuthenticationResults(GOOGLE_RESULTS);
    expect(passes(result, 'example.com', ['mx.google.com'])).toBe(true);
    expect(passes(result, 'other.test', ['mx.google.com'])).toBe(false);
  });

  it.each([
    [
      'both aligned',
      'mx.test; spf=pass smtp.mailfrom=bounce.example.com; dkim=pass header.d=example.com; dmarc=none',
      true,
    ],
    [
      'dkim for another domain',
      'mx.test; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=esp.test; dmarc=none',
      false,
    ],
    [
      'spf for another domain',
      'mx.test; spf=pass smtp.mailfrom=esp.test; dkim=pass header.d=example.com',
      false,
    ],
    [
      'spf softfail',
      'mx.test; spf=softfail smtp.mailfrom=example.com; dkim=pass header.d=example.com',
      false,
    ],
    ['no dkim', 'mx.test; spf=pass smtp.mailfrom=example.com', false],
    [
      'dmarc fail',
      'mx.test; spf=fail smtp.mailfrom=example.com; dkim=fail header.d=example.com; dmarc=fail header.from=example.com',
      false,
    ],
    [
      'one of two signatures passes',
      'mx.test; dkim=fail header.d=esp.test; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=example.com',
      true,
    ],
    [
      'look-alike domain',
      'mx.test; spf=pass smtp.mailfrom=notexample.com; dkim=pass header.d=notexample.com',
      false,
    ],
  ])('without DMARC, passes only when SPF and DKIM both pass aligned: %s', (_, header, ok) => {
    expect(passes(fromAuthenticationResults(header), 'example.com', ['mx.test'])).toBe(ok);
  });

  it('fails closed without results', () => {
    expect(evaluateSenderAuthentication(null, 'example.com', ['mx.google.com'])).toBe(RESULT_FAIL);
    expect(evaluateSenderAuthentication(null, 'example.com')).toBe(RESULT_NOT_CONFIGURED);
    expect(fromAuthenticationResults('')).toBeNull();
  });

  it('trusts an Authentication-Results header only from a configured authserv-id', () => {
    const result = fromAuthenticationResults(GOOGLE_RESULTS);
    // No list: nothing says the header is our own server's, so it never passes.
    expect(evaluateSenderAuthentication(result, 'example.com')).toBe(RESULT_NOT_CONFIGURED);
    // Listed, but this header names another server.
    expect(evaluateSenderAuthentication(result, 'example.com', ['mx.example.net'])).toBe(
      RESULT_FAIL,
    );
    expect(
      evaluateSenderAuthentication(result, 'example.com', ['mx.example.net', 'mx.google.com']),
    ).toBe(RESULT_PASS);
  });

  it('uses SES verdicts without a trusted authserv-id', () => {
    const pass = fromSesReceipt({ dmarcVerdict: { status: 'PASS' } }, 'dana@example.com');
    const fail = fromSesReceipt({ dmarcVerdict: { status: 'FAIL' } }, 'dana@example.com');
    expect(evaluateSenderAuthentication(pass, 'example.com')).toBe(RESULT_PASS);
    expect(evaluateSenderAuthentication(fail, 'example.com')).toBe(RESULT_FAIL);
  });

  it('reports missing SES verdicts independently of the header trust list', () => {
    const message = new SESInboundParser().parse({
      Type: 'Notification',
      Message: JSON.stringify({ mail: { source: 'dana@example.com' }, receipt: {} }),
    });
    expect(
      evaluateSenderAuthentication(message.authentication, 'example.com', ['mx.example.com']),
    ).toBe(RESULT_NOT_CONFIGURED);
  });

  it('reads SES receipt verdicts', () => {
    const result = fromSesReceipt(
      {
        spfVerdict: { status: 'PASS' },
        dkimVerdict: { status: 'PASS' },
        dmarcVerdict: { status: 'FAIL' },
      },
      'bounce@example.com',
      ['v=1; a=rsa-sha256; d=example.com; s=s1; b=abc'],
    );
    expect(result).toMatchObject({
      source: 'ses',
      spf: 'pass',
      dkim: 'pass',
      dmarc: 'fail',
      spfDomain: 'example.com',
      dkimDomains: ['example.com'],
    });
    expect(passes(result, 'example.com')).toBe(true);
  });

  it('does not guess the SES DKIM domain when several signatures are present', () => {
    const result = fromSesReceipt(
      {
        spfVerdict: { status: 'PASS' },
        dkimVerdict: { status: 'PASS' },
        dmarcVerdict: { status: 'GRAY' },
      },
      'bounce@example.com',
      ['v=1; d=example.com; b=a', 'v=1; d=esp.test; b=b'],
    );
    expect(result?.dkimDomains).toEqual([]);
    expect(passes(result, 'example.com')).toBe(false);
  });

  it('trusts only the first Authentication-Results header in each parser', () => {
    const forged = 'attacker.test; dmarc=pass header.from=example.com';
    const real = 'mx.receiver.test; dmarc=fail header.from=example.com';

    const postmark = new PostmarkInboundParser().parse({
      From: 'dana@example.com',
      To: 'support@d.test',
      Subject: 'x',
      TextBody: 'x',
      Headers: [
        { Name: 'Authentication-Results', Value: real },
        { Name: 'Authentication-Results', Value: forged },
      ],
    });
    const mailgun = new MailgunInboundParser().parse({
      from: 'dana@example.com',
      recipient: 'support@d.test',
      subject: 'x',
      'body-plain': 'x',
      'message-headers': JSON.stringify([
        ['Authentication-Results', real],
        ['Authentication-Results', forged],
      ]),
    });

    for (const result of [postmark.authentication, mailgun.authentication]) {
      expect(result?.dmarc).toBe('fail');
      expect(result?.authservId).toBe('mx.receiver.test');
    }
  });

  it('reads SES verdicts from a notification and ignores headers inside the message', () => {
    const message = JSON.stringify({
      mail: {
        source: 'dana@example.com',
        destination: ['support@d.test'],
        headers: [
          {
            name: 'Authentication-Results',
            value: 'attacker.test; dmarc=pass header.from=example.com',
          },
          { name: 'Delivered-To', value: 'reply+1.a2.0123456789abcdef@d.test' },
        ],
        commonHeaders: { from: ['dana@example.com'], to: ['support@d.test'], subject: 'x' },
      },
      receipt: {
        spfVerdict: { status: 'PASS' },
        dkimVerdict: { status: 'FAIL' },
        dmarcVerdict: { status: 'FAIL' },
      },
    });
    const result = new SESInboundParser().parse({ Type: 'Notification', Message: message });

    expect(result.authentication).toMatchObject({
      source: 'ses',
      dmarc: 'fail',
      dkim: 'fail',
      spf: 'pass',
    });
    expect(result.headers).toContainEqual({
      name: 'Delivered-To',
      value: 'reply+1.a2.0123456789abcdef@d.test',
    });
  });
});

describe('inbound message helpers', () => {
  it('lists the recipient and the To, Delivered-To and X-Original-To addresses once each', () => {
    const message = parsed({
      to: 'Support <support@d.test>',
      headers: [
        { name: 'To', value: '"Dana" <reply+1.aAbC.0123456789abcdef@d.test>, SUPPORT@d.test' },
        { name: 'Delivered-To', value: 'delivered@d.test' },
        { name: 'X-Original-To', value: 'original@d.test' },
        { name: 'Cc', value: 'cc@d.test' },
      ],
    });
    expect(recipientAddresses(message)).toEqual([
      'support@d.test',
      'reply+1.aAbC.0123456789abcdef@d.test',
      'delivered@d.test',
      'original@d.test',
    ]);
  });

  it('reads the Mailgun message-headers into the header list', () => {
    const result = new MailgunInboundParser().parse({
      from: 'dana@example.com',
      recipient: 'support@d.test',
      'message-headers': JSON.stringify([
        ['Delivered-To', 'x@d.test'],
        ['Auto-Submitted', 'auto-replied'],
      ]),
    });
    expect(result.headers).toEqual([
      { name: 'Delivered-To', value: 'x@d.test' },
      { name: 'Auto-Submitted', value: 'auto-replied' },
    ]);
    expect(isAutoReply(result)).toBe(true);
  });

  it.each([
    [[{ name: 'Auto-Submitted', value: 'auto-replied' }], true],
    [[{ name: 'auto-submitted', value: 'auto-generated; owner-email=x@y' }], true],
    [[{ name: 'Auto-Submitted', value: 'no' }], false],
    [[{ name: 'Precedence', value: 'bulk' }], true],
    [[{ name: 'Precedence', value: 'list' }], false],
    [[{ name: 'X-Autoreply', value: 'yes' }], true],
    [[{ name: 'X-Autorespond', value: 'yes' }], true],
    [[], false],
  ])('recognises an automatic reply (%j)', (headers, expected) => {
    expect(isAutoReply(parsed({ headers }))).toBe(expected);
  });
});
