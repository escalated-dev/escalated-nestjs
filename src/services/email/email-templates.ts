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
}

export interface ReplyPostedData {
  ticket: { id: number; referenceNumber: string; subject: string };
  reply: { body: string };
  contact: { email: string; name: string | null };
  appName: string;
  appUrl?: string;
  guestAccessToken: string;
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

  const subject = `[${ticket.referenceNumber}] We received your request — ${ticket.subject}`;
  const text =
    `${greeting(contact.name)}${LINE}` +
    `Thanks for reaching out to ${appName}. We've received your request and will get back to you soon.${LINE}` +
    `Reference: ${ticket.referenceNumber}${LINE}` +
    `Subject: ${ticket.subject}${LINE}` +
    `Your message:\n${ticket.description}${LINE}` +
    (portalLink ? `View or reply: ${portalLink}${LINE}` : '') +
    `— ${appName}`;

  const html = htmlWrap(
    `<p>${greeting(contact.name)}</p>` +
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

  const subject = `[${ticket.referenceNumber}] Re: ${ticket.subject}`;
  const text =
    `${greeting(contact.name)}${LINE}` +
    `We've posted a reply on your ticket.${LINE}` +
    `${reply.body}${LINE}` +
    (portalLink ? `View the full conversation: ${portalLink}${LINE}` : '') +
    `— ${appName}`;

  const html = htmlWrap(
    `<p>${greeting(contact.name)}</p>` +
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
    `<p>${greeting(contact.name)}</p>` +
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
   * For `reply`: the reply's text, whether it is an internal note or the
   * customer's own words, and the agent who wrote it.
   */
  reply?: {
    body: string;
    isInternal?: boolean;
    fromCustomer?: boolean;
    authorName?: string | null;
  };
  /** For `status_changed`: the status names. */
  status?: { from: string | null; to: string };
  appName: string;
  url: string | null;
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
 * `notify_requesters_by_email`: a new ticket, a reply or internal note, an
 * assignment, and a status change. Subjects carry the ticket reference, which
 * inbound mail also matches on.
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
      if (reply?.isInternal) {
        intro = reply.authorName
          ? `${reply.authorName} added an internal note.`
          : 'An internal note was added.';
      } else if (recipient.isAgent && reply?.fromCustomer) {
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

  const text =
    `${greeting(recipient.name)}${LINE}` +
    `${intro}${LINE}` +
    facts.map(([label, value]) => `${label}: ${value}`).join('\n') +
    LINE +
    (quote ? `${quote}${LINE}` : '') +
    (url ? `${linkLabel}: ${url}${LINE}` : '') +
    `${appName}`;

  const html = htmlWrap(
    `<p>${escapeHtml(greeting(recipient.name))}</p>` +
      `<p>${escapeHtml(intro)}</p>` +
      `<p>${facts.map(([label, value]) => `<strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}`).join('<br/>')}</p>` +
      (quote ? quoteHtml(quote) : '') +
      (url ? `<p><a href="${escapeHtml(url)}">${escapeHtml(linkLabel)}</a></p>` : '') +
      `<p style="color:#888;font-size:12px">${escapeHtml(appName)}</p>`,
  );

  return { subject, html, text };
}
