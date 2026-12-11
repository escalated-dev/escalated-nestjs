import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import { Contact } from '../../entities/contact.entity';
import { Reply } from '../../entities/reply.entity';
import { Ticket } from '../../entities/ticket.entity';
import { routeUrl } from '../../ui/routes';
import { UiDataService } from '../../ui/ui-data.service';
import { uiEnabled } from '../../ui/ui-options';
import { KnowledgeBaseService } from '../knowledge-base.service';
import { isCustomerSideReply } from '../ticket-reads.service';
import { AiSettings } from './ai-settings';

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  sect: '§',
  deg: '°',
  times: '×',
  divide: '÷',
  laquo: '«',
  raquo: '»',
  bull: '•',
  middot: '·',
};

function codePoint(value: number, entity: string): string {
  if (!Number.isFinite(value) || value < 0 || value > 0x10ffff) return entity;
  try {
    return String.fromCodePoint(value);
  } catch {
    return entity;
  }
}

/** `&amp;`, `&#39;`, `&#x27;` and the common named entities, decoded once. */
function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (entity, name: string) => {
    if (name[0] === '#') {
      const hex = name[1] === 'x' || name[1] === 'X';
      return codePoint(Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10), entity);
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
  });
}

/** Line breaks for `<br>` and block ends, tags removed, entities decoded. */
function htmlToText(html: string): string {
  let text = String(html ?? '').replace(/\r\n?/g, '\n');
  text = text.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  text = text.replace(/<\/\s*(p|div|li|h[1-6]|blockquote|tr)\s*>/gi, '\n');
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  text = text.replace(/<\/?[a-z!][^>]*>/gi, '');
  return decodeHtmlEntities(text);
}

export const MAX_ARTICLES = 3;
export const ARTICLE_CHARACTERS = 1500;

/** Laravel's Str::limit: at most `limit` characters, then `end`. */
export function limitText(text: string, limit: number, end = '...'): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return chars.slice(0, limit).join('').trimEnd() + end;
}

/**
 * HTML to plain text: block ends become line breaks, tags go, entities are
 * decoded, runs of blank lines collapse.
 */
export function plainText(html: string): string {
  return htmlToText(String(html ?? ''))
    .replace(/[ \t]+/gu, ' ')
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function length(messages: string[]): number {
  return messages.reduce((sum, message) => sum + Array.from(message).length, 0) + messages.length;
}

function stamp(at: Date | string | null | undefined): string {
  if (!at) return '';
  const date = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(
    date.getUTCHours(),
  )}:${pad(date.getUTCMinutes())}`;
}

/**
 * The ticket text an AI assist prompt carries (docs/ai-assist.md).
 *
 * Subject, status, priority, department, requester name (email only when the
 * admin allows it), the public conversation oldest first, internal notes only
 * when the admin allows them, and for Suggest reply up to three matching
 * published knowledge base articles. The oldest messages are dropped first to
 * stay under `ai.maxContextCharacters`.
 */
@Injectable()
export class TicketContext {
  constructor(
    private readonly settings: AiSettings,
    private readonly ui: UiDataService,
    private readonly knowledgeBase: KnowledgeBaseService,
    @InjectRepository(Reply) private readonly replies: Repository<Reply>,
    @InjectRepository(Contact) private readonly contacts: Repository<Contact>,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  async build(ticket: Ticket, withKnowledgeBase = false): Promise<string> {
    const limit = this.settings.maxContextCharacters();
    const requester = await this.requester(ticket);

    const header = await this.header(ticket, requester);
    const articles = withKnowledgeBase ? await this.articles(ticket) : '';
    const budget = limit - Array.from(header).length - Array.from(articles).length;

    const messages = await this.messages(ticket, requester.name);
    let dropped = 0;

    // Drop the oldest messages until the rest fit; the newest one always
    // stays, cut down if it alone is too long.
    while (messages.length > 1 && length(messages) > budget) {
      messages.shift();
      dropped++;
    }
    if (messages.length && length(messages) > budget) {
      messages[0] = limitText(messages[0], Math.max(500, budget), ' [cut]');
    }

    let conversation = 'Conversation, oldest first:\n';
    if (dropped > 0) conversation += `(${dropped} earlier message(s) left out for length.)\n`;
    conversation += messages.length ? messages.join('\n') : '(no messages)\n';

    return `${header}\n${conversation}${articles !== '' ? `\n${articles}` : ''}`.trim();
  }

  /** The requester's name and email, as the ticket page shows them. */
  private async requester(ticket: Ticket): Promise<{ name: string; email: string }> {
    const directory = await this.ui.directory([ticket.requesterId]);
    const known = ticket.requesterId != null ? directory.get(String(ticket.requesterId)) : null;
    let contact: Contact | null = null;
    if (ticket.contactId != null) {
      contact = await this.contacts.findOne({ where: { id: ticket.contactId } }).catch(() => null);
    }
    return {
      name: contact?.name || known?.name || ticket.requester_name || 'Guest',
      email: contact?.email || known?.email || ticket.requester_email || '',
    };
  }

  private async header(ticket: Ticket, requester: { name: string; email: string }) {
    const value = (raw: string | null | undefined) => String(raw || 'none').replace(/_/g, ' ');
    const lines = [
      `Subject: ${plainText(ticket.subject ?? '')}`,
      `Status: ${value(ticket.status?.slug)}`,
      `Priority: ${value(ticket.priority)}`,
      `Department: ${ticket.department?.name ?? 'none'}`,
      `Customer: ${plainText(requester.name)}`,
    ];
    if ((await this.settings.get('ai_include_customer_email')) && requester.email !== '') {
      lines.push(`Customer email: ${requester.email}`);
    }
    return `${lines.join('\n')}\n`;
  }

  private async messages(ticket: Ticket, requesterName: string): Promise<string[]> {
    const entries: Array<[Date | string | null, string, string]> = [];

    if (String(ticket.description ?? '').trim() !== '') {
      entries.push([
        ticket.createdAt,
        `Customer (${plainText(requesterName)})`,
        String(ticket.description),
      ]);
    }

    const notes = await this.settings.get('ai_include_internal_notes');
    const replies = await this.replies.find({
      where: notes ? { ticketId: ticket.id } : { ticketId: ticket.id, isInternal: false },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    const directory = await this.ui.directory(replies.map((reply) => reply.userId));

    for (const reply of replies) {
      const customer = isCustomerSideReply(reply, ticket);
      const known = reply.userId != null ? directory.get(String(reply.userId))?.name : null;
      const name =
        known ||
        (customer
          ? requesterName
          : reply.userId != null && reply.userId !== ''
            ? 'Agent'
            : 'System');
      const who = reply.isInternal
        ? `Internal note by agent (${plainText(name)}), not visible to the customer`
        : `${customer ? 'Customer' : 'Agent'} (${plainText(name)})`;
      entries.push([reply.createdAt, who, String(reply.body ?? '')]);
    }

    const messages: string[] = [];
    for (const [at, who, body] of entries) {
      const text = plainText(body);
      if (text === '') continue;
      messages.push(`[${stamp(at)}] ${who}:\n${text}\n`);
    }
    return messages;
  }

  private async articles(ticket: Ticket): Promise<string> {
    if (!(await this.settings.get('ai_knowledge_base'))) return '';
    if (this.options.enableKnowledgeBase === false) return '';

    const words = [
      ...new Set(
        String(ticket.subject ?? '')
          .toLowerCase()
          .split(/[^\p{L}\p{N}]+/u)
          .filter((word) => Array.from(word).length >= 4),
      ),
    ]
      .sort((a, b) => Array.from(b).length - Array.from(a).length)
      .slice(0, 5);
    if (!words.length) return '';

    // Articles matching the longest word come first, then the others.
    const found = new Map<number, { title: string; slug: string; content: string }>();
    for (const word of words) {
      if (found.size >= MAX_ARTICLES) break;
      const matches = await this.knowledgeBase.searchForAgents(word, MAX_ARTICLES).catch(() => []);
      for (const article of matches) {
        if (found.size >= MAX_ARTICLES) break;
        if (!found.has(article.id)) found.set(article.id, article);
      }
    }
    if (!found.size) return '';

    let text = 'Knowledge base articles that may help:\n';
    for (const article of found.values()) {
      text += `\nTitle: ${plainText(article.title ?? '')}\n`;
      if (uiEnabled(this.options)) text += `Link: ${this.articleUrl(article.slug)}\n`;
      text += `${limitText(plainText(article.content ?? ''), ARTICLE_CHARACTERS, ' [cut]')}\n`;
    }
    return text;
  }

  private articleUrl(slug: string): string {
    const path = routeUrl('escalated.customer.kb.show', { slug });
    const base = (this.options.appUrl ?? '').replace(/\/+$/, '');
    return `${base}${path}`;
  }
}
