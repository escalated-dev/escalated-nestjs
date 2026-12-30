import { replyMarkerLine } from './quoted-reply';

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface TicketCreatedData {
  ticket: { id: number; referenceNumber: string; subject: string; description: string };
  contact: { email: string; name: string | null };
  appName: string;
  appUrl?: string;
  guestAccessToken: string;
  /** Start with the "reply above this line" marker (replies by email). */
  marker?: boolean;
}

export interface ReplyPostedData {
  ticket: { id: number; referenceNumber: string; subject: string };
  reply: { body: string };
  contact: { email: string; name: string | null };
  appName: string;
  appUrl?: string;
  guestAccessToken: string;
  /** Start with the "reply above this line" marker (replies by email). */
  marker?: boolean;
}

export interface SignupInviteData {
  ticket: { id: number; referenceNumber: string };
  contact: { email: string; name: string | null };
  appName: string;
  signupUrl: string;
}

const LINE = '\n\n';

function greeting(name: string | null): string {
  return name ? `Hi ${name},` : 'Hi,';
}

function escape(s: string): string {
  return s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
}

/** What staff copies with their own Reply-To say about answering by email. */
export const AGENT_REPLY_HINT =
  'Reply to this email to answer the customer, or start with #note for an internal note.';

/**
 * The lines that start a notification while replies by email are on: the
 * marker the inbound side cuts at, and for a staff copy with its own Reply-To
 * the hint. Empty (so mail is unchanged) while both are off.
 */
function replyLead(marker: boolean | undefined, hint: boolean | undefined) {
  const lines: string[] = [];
  if (marker) lines.push(replyMarkerLine());
  if (hint) lines.push(AGENT_REPLY_HINT);
  return {
    text: lines.map((line) => `${line}${LINE}`).join(''),
    html: lines.map((line) => `<p style="color:#888;font-size:12px">${escape(line)}</p>`).join(''),
  };
}

function htmlWrap(inner: string): string {
  return `<!doctype html><html><body style="font-family:system-ui,sans-serif;max-width:600px;margin:0 auto;padding:20px;color:#222">${inner}</body></html>`;
}

export function renderTicketCreated(data: TicketCreatedData): RenderedEmail {
  const { ticket, contact, appName, appUrl, guestAccessToken } = data;
  // No link once the permanent token is gone (verified guest access).
  const portalLink =
    appUrl && guestAccessToken
      ? `${appUrl}/tickets/${ticket.id}?guest_token=${guestAccessToken}`
      : null;
  const lead = replyLead(data.marker, false);

  const subject = `[${ticket.referenceNumber}] We received your request — ${ticket.subject}`;
  const text =
    lead.text +
    `${greeting(contact.name)}${LINE}` +
    `Thanks for reaching out to ${appName}. We've received your request and will get back to you soon.${LINE}` +
    `Reference: ${ticket.referenceNumber}${LINE}` +
    `Subject: ${ticket.subject}${LINE}` +
    `Your message:\n${ticket.description}${LINE}` +
    (portalLink ? `View or reply: ${portalLink}${LINE}` : '') +
    `— ${appName}`;

  const html = htmlWrap(
    lead.html +
      `<p>${escapeHtml(greeting(contact.name))}</p>` +
      `<p>Thanks for reaching out to <strong>${escape(appName)}</strong>. We've received your request and will get back to you soon.</p>` +
      `<p><strong>Reference:</strong> ${escape(ticket.referenceNumber)}<br/>` +
      `<strong>Subject:</strong> ${escape(ticket.subject)}</p>` +
      `<blockquote style="border-left:3px solid #ddd;padding-left:12px;color:#555">${escape(ticket.description).replace(/\n/g, '<br/>')}</blockquote>` +
      (portalLink ? `<p><a href="${portalLink}">View or reply to your ticket</a></p>` : '') +
      `<p style="color:#888;font-size:12px">— ${escape(appName)}</p>`,
  );

  return { subject, html, text };
}

export function renderReplyPosted(data: ReplyPostedData): RenderedEmail {
  const { ticket, reply, contact, appName, appUrl, guestAccessToken } = data;
  // No link once the permanent token is gone (verified guest access).
  const portalLink =
    appUrl && guestAccessToken
      ? `${appUrl}/tickets/${ticket.id}?guest_token=${guestAccessToken}`
      : null;

  const lead = replyLead(data.marker, false);

  const subject = `[${ticket.referenceNumber}] Re: ${ticket.subject}`;
  const text =
    lead.text +
    `${greeting(contact.name)}${LINE}` +
    `We've posted a reply on your ticket.${LINE}` +
    `${reply.body}${LINE}` +
    (portalLink ? `View the full conversation: ${portalLink}${LINE}` : '') +
    `— ${appName}`;

  const html = htmlWrap(
    lead.html +
      `<p>${escapeHtml(greeting(contact.name))}</p>` +
      `<p>We've posted a reply on your ticket.</p>` +
      `<blockquote style="border-left:3px solid #ddd;padding-left:12px;color:#555">${escape(reply.body).replace(/\n/g, '<br/>')}</blockquote>` +
      (portalLink ? `<p><a href="${portalLink}">View the full conversation</a></p>` : '') +
      `<p style="color:#888;font-size:12px">— ${escape(appName)}</p>`,
  );

  return { subject, html, text };
}

export function renderSignupInvite(data: SignupInviteData): RenderedEmail {
  const { ticket, contact, appName, signupUrl } = data;
  const subject = `Create your ${appName} account to track ticket ${ticket.referenceNumber}`;
  const text =
    `${greeting(contact.name)}${LINE}` +
    `You can create an account to track this ticket (and all future ones) from one place.${LINE}` +
    `Create your account: ${signupUrl}${LINE}` +
    `— ${appName}`;

  const html = htmlWrap(
    `<p>${escapeHtml(greeting(contact.name))}</p>` +
      `<p>You can create an account to track this ticket (and all future ones) from one place.</p>` +
      `<p><a href="${signupUrl}" style="background:#2563eb;color:#fff;padding:10px 20px;text-decoration:none;border-radius:6px;display:inline-block">Create your ${escape(appName)} account</a></p>` +
      `<p style="color:#888;font-size:12px">— ${escape(appName)}</p>`,
  );

  return { subject, html, text };
}

export type TicketNotificationKind = 'new_ticket' | 'reply' | 'assigned' | 'status_changed';

export interface TicketNotificationData {
  kind: TicketNotificationKind;
  ticket: { referenceNumber: string; subject: string; description?: string; priority?: string };
  recipient: { name: string | null; isAgent: boolean };
  /**
   * For `reply`: the reply's text, whether it is the customer's own words,
   * and the agent who wrote it.
   */
  reply?: {
    body: string;
    fromCustomer?: boolean;
    authorName?: string | null;
  };
  /** For `status_changed`: the status names. */
  status?: { from: string | null; to: string };
  appName: string;
  url: string | null;
  /** Start with the "reply above this line" marker (replies by email). */
  marker?: boolean;
  /** This staff copy carries the recipient's own Reply-To: say they can answer by email. */
  agentReplyHint?: boolean;
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );
}

function quoteHtml(s: string): string {
  return `<blockquote style="border-left:3px solid #ddd;padding-left:12px;color:#555">${escapeHtml(s).replace(/\n/g, '<br/>')}</blockquote>`;
}

/**
 * The ticket notifications behind `notify_agents_by_email` and
 * `notify_requesters_by_email`: a new ticket, a public reply, an assignment,
 * and a status change (internal notes are never mailed). Subjects carry the
 * ticket reference, which inbound mail also matches on.
 */
export function renderTicketNotification(data: TicketNotificationData): RenderedEmail {
  const { kind, ticket, recipient, reply, status, appName, url } = data;
  const ref = ticket.referenceNumber;
  let subject: string;
  let intro: string;
  const facts: Array<[string, string]> = [];
  let quote: string | null = null;

  switch (kind) {
    case 'new_ticket':
      subject = `[${ref}] New ticket: ${ticket.subject}`;
      intro = recipient.isAgent
        ? 'A new support ticket has been created.'
        : `Thanks for reaching out to ${appName}. We've received your request and will get back to you soon.`;
      facts.push(['Subject', ticket.subject]);
      if (recipient.isAgent && ticket.priority) facts.push(['Priority', ticket.priority]);
      quote = ticket.description ?? null;
      break;
    case 'reply':
      subject = `[${ref}] Re: ${ticket.subject}`;
      if (recipient.isAgent && reply?.fromCustomer) {
        intro = 'The customer replied to the ticket.';
      } else if (recipient.isAgent) {
        intro = reply?.authorName
          ? `${reply.authorName} replied to the ticket.`
          : 'A new reply was added to the ticket.';
      } else {
        intro = "We've posted a reply on your ticket.";
      }
      quote = reply?.body ?? null;
      break;
    case 'assigned':
      subject = `[${ref}] Ticket assigned to you: ${ticket.subject}`;
      intro = 'A ticket has been assigned to you.';
      facts.push(['Subject', ticket.subject]);
      if (ticket.priority) facts.push(['Priority', ticket.priority]);
      break;
    case 'status_changed':
      subject = `[${ref}] Status updated: ${status?.to ?? 'updated'}`;
      intro = recipient.isAgent
        ? 'The status of this ticket has been updated.'
        : 'The status of your ticket has been updated.';
      facts.push(['Subject', ticket.subject]);
      if (status?.from) facts.push(['From', status.from]);
      if (status?.to) facts.push(['To', status.to]);
      break;
  }

  facts.unshift(['Reference', ref]);
  const linkLabel = kind === 'reply' ? 'View the full conversation' : 'View the ticket';
  const lead = replyLead(data.marker, data.agentReplyHint);

  const text =
    lead.text +
    `${greeting(recipient.name)}${LINE}` +
    `${intro}${LINE}` +
    facts.map(([label, value]) => `${label}: ${value}`).join('\n') +
    LINE +
    (quote ? `${quote}${LINE}` : '') +
    (url ? `${linkLabel}: ${url}${LINE}` : '') +
    `${appName}`;

  const html = htmlWrap(
    lead.html +
      `<p>${escapeHtml(greeting(recipient.name))}</p>` +
      `<p>${escapeHtml(intro)}</p>` +
      `<p>${facts.map(([label, value]) => `<strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}`).join('<br/>')}</p>` +
      (quote ? quoteHtml(quote) : '') +
      (url ? `<p><a href="${escapeHtml(url)}">${escapeHtml(linkLabel)}</a></p>` : '') +
      `<p style="color:#888;font-size:12px">${escapeHtml(appName)}</p>`,
  );

  return { subject, html, text };
}

/** Why an agent's emailed reply did not post, as the notice words it. */
export const AGENT_REPLY_REJECTION_REASONS: Record<string, string> = {
  sender_mismatch: 'it was sent from an address that does not match your account.',
  not_authenticated:
    'your mail server did not prove the message came from your domain (DMARC, or SPF and DKIM, did not pass).',
  authentication_not_configured:
    'sender checks for replies by email are not set up yet. An administrator needs to finish the setup under Settings > Replies by Email.',
  domain_not_allowed: 'replies by email are not accepted from your email domain.',
  no_access: 'you no longer have access to this ticket.',
  ticket_not_found: 'the ticket no longer exists.',
  empty_body: 'no new text was found above the quoted message.',
};

export interface AgentReplyRejectedData {
  reference: string;
  reason: string;
  url: string | null;
  appName: string;
}

/** The notice a staff member gets when their emailed reply is rejected. */
export function renderAgentReplyRejected(data: AgentReplyRejectedData): RenderedEmail {
  const { reference, url, appName } = data;
  const reason = AGENT_REPLY_REJECTION_REASONS[data.reason] ?? 'it could not be accepted.';
  const subject = `Your reply to ${reference} did not post`;
  const intro = `Your emailed reply to ticket ${reference} did not post: ${reason}`;
  const next = 'Open the ticket to reply there instead.';

  const text =
    `${intro}${LINE}` + `${next}${LINE}` + (url ? `View Ticket: ${url}${LINE}` : '') + appName;
  const html = htmlWrap(
    `<p>${escapeHtml(intro)}</p>` +
      `<p>${escapeHtml(next)}</p>` +
      (url ? `<p><a href="${escapeHtml(url)}">View Ticket</a></p>` : '') +
      `<p style="color:#888;font-size:12px">${escapeHtml(appName)}</p>`,
  );
  return { subject, html, text };
}
