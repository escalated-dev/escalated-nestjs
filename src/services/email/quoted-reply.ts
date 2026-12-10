/**
 * Cuts the quoted history off an emailed reply, so only the new text is saved
 * on the ticket. A port of escalated-laravel's `QuotedReply`, with the same
 * rules and test fixtures.
 *
 * The cut is made at the earliest of:
 *
 *  1. the marker line notifications carry while agent replies or requester
 *     stripping are on: "##- Reply above this line -##" (any line between
 *     "##-" and "-##" counts, so a translated marker works too);
 *  2. a "-----Original Message-----" line (Outlook desktop, Lotus);
 *  3. an "On <date>, <name> wrote:" line (Gmail, Apple Mail, Thunderbird),
 *     also when a client wraps it over two or three lines or quotes it
 *     with ">";
 *  4. an Outlook header block: a "From:" line followed within four lines by
 *     "Sent:" or "Date:", together with the "____" rule above it.
 *
 * Lines 2 to 4 are also matched in German, French, Spanish, Dutch and
 * Italian. Text above the cut is kept as written. If nothing is left above
 * the cut (someone replied below the quote), the body is kept whole by
 * default rather than losing what they wrote; agent replies pass
 * `keepWholeIfEmpty: false` and are rejected instead.
 *
 * HTML bodies are cut at the first quote container Gmail, Apple Mail or
 * Outlook writes (gmail_quote, blockquote type=cite, divRplyFwdMsg,
 * appendonsend, the Outlook border-top header div) or the first text matching
 * lines 1 to 3. The markup above the cut keeps its formatting.
 */

/** The words of the marker line. */
export const REPLY_MARKER_TEXT = 'Reply above this line';

/** A marker line, possibly quoted with ">" by the replying client. */
export const MARKER_PATTERN = /^[\s>﻿​]*##-.*-##\s*$/u;

const ORIGINAL_MESSAGE_PATTERN =
  /^[\s>]*-{2,}\s*(Original Message|Ursprüngliche Nachricht|Message d'origine|Mensaje original|Oorspronkelijk bericht|Messaggio originale)\s*-{2,}\s*$/iu;

/** A complete attribution line ending in "wrote:" (or a translation). */
const WROTE_PATTERN =
  /^[\s>]*(On|Am|Le|El|Op|Il)\s.+(wrote|schrieb|a écrit|escribió|schreef|ha scritto)\s*:\s*$/iu;

const WROTE_START_PATTERN = /^[\s>]*(On|Am|Le|El|Op|Il)\s.+/iu;

const WROTE_END_PATTERN = /(wrote|schrieb|a écrit|escribió|schreef|ha scritto)\s*:\s*$/iu;

const HEADER_FROM_PATTERN = /^[\s>]*\*?(From|Von|De|Van|Da)\s*:\*?\s*\S/iu;

const HEADER_SENT_PATTERN =
  /^[\s>]*\*?(Sent|Date|Gesendet|Datum|Envoyé|Enviado|Fecha|Verzonden|Inviato|Data)\s*:\*?\s*\S/iu;

const RULE_PATTERN = /^[\s>]*_{8,}\s*$/;

/** The marker line put at the top of notifications. */
export function replyMarkerLine(): string {
  return `##- ${REPLY_MARKER_TEXT} -##`;
}

function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

/** Cut quoted history from a plain-text body. */
export function stripQuotedText(text: string, keepWholeIfEmpty = true): string {
  const lines = splitLines(text);
  const cut = cutLine(lines);
  if (cut === null) return text;

  const kept = lines.slice(0, cut).join('\n').trimEnd();
  if (kept.trim() === '') return keepWholeIfEmpty ? text : '';
  return kept;
}

/** Index of the first line of quoted history, or null. */
function cutLine(lines: string[]): number | null {
  const count = lines.length;
  for (let i = 0; i < count; i++) {
    const line = lines[i];

    if (MARKER_PATTERN.test(line) || ORIGINAL_MESSAGE_PATTERN.test(line)) {
      return includeRuleAbove(lines, i);
    }

    if (WROTE_PATTERN.test(line)) return i;

    // Gmail wraps a long attribution: "On ..., Name <" / "address> wrote:".
    if (WROTE_START_PATTERN.test(line)) {
      for (let j = i + 1; j <= Math.min(i + 2, count - 1); j++) {
        if (lines[j].trim() === '') break;
        if (WROTE_END_PATTERN.test(lines[j])) return i;
      }
    }

    if (HEADER_FROM_PATTERN.test(line)) {
      for (let j = i + 1; j <= Math.min(i + 4, count - 1); j++) {
        if (HEADER_SENT_PATTERN.test(lines[j])) return includeRuleAbove(lines, i);
      }
    }
  }
  return null;
}

/**
 * Move a cut up to an Outlook "________" rule just above it, skipping blank
 * lines between them.
 */
function includeRuleAbove(lines: string[], index: number): number {
  for (let k = index - 1; k >= 0; k--) {
    if (lines[k].trim() === '') continue;
    return RULE_PATTERN.test(lines[k]) ? k : index;
  }
  return index;
}

// ---------------------------------------------------------------------------
// HTML

const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'title', 'textarea']);

/** Elements whose end starts a new line in the text of an HTML body. */
const BLOCK_ELEMENTS = new Set([
  'p',
  'div',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'tr',
  'blockquote',
  'pre',
  'table',
  'ul',
  'ol',
]);

interface HtmlElement {
  kind: 'element';
  name: string;
  /** The opening tag as written. */
  open: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
  parent: HtmlElement | null;
}

interface HtmlRaw {
  kind: 'text' | 'other';
  /** As written (entities not decoded). */
  raw: string;
  parent: HtmlElement | null;
}

type HtmlNode = HtmlElement | HtmlRaw;

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    const name = match[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

function selfClosing(element: HtmlElement): boolean {
  return VOID_ELEMENTS.has(element.name) || /\/\s*>$/.test(element.open);
}

/**
 * A forgiving HTML tree builder: enough to find the quote in a reply and cut
 * it off, writing everything above it back as it was written. Linear in the
 * input: no pattern can scan past the next "<" or ">", and nothing recurses.
 */
function parseHtml(html: string): HtmlElement {
  const root: HtmlElement = {
    kind: 'element',
    name: '#root',
    open: '',
    attrs: {},
    children: [],
    parent: null,
  };
  const lower = html.toLowerCase();
  let current = root;
  const token =
    /<!--[\s\S]*?(?:-->|$)|<![^<>]*>|<\?[^<>]*>|<\/?([A-Za-z][\w:-]*)((?:"[^"<>]*"|'[^'<>]*'|[^'"<>])*)>/g;
  let last = 0;
  let match: RegExpExecArray | null;

  const addRaw = (kind: 'text' | 'other', raw: string) => {
    if (raw) current.children.push({ kind, raw, parent: current });
  };

  while ((match = token.exec(html))) {
    addRaw('text', html.slice(last, match.index));
    last = token.lastIndex;
    const text = match[0];
    const name = match[1]?.toLowerCase();
    if (!name) {
      addRaw('other', text);
      continue;
    }
    if (text.startsWith('</')) {
      // Close the nearest open element of that name; ignore a stray one.
      for (let node: HtmlElement | null = current; node && node !== root; node = node.parent) {
        if (node.name === name) {
          current = node.parent ?? root;
          break;
        }
      }
      continue;
    }
    const element: HtmlElement = {
      kind: 'element',
      name,
      open: text,
      attrs: parseAttributes(match[2] ?? ''),
      children: [],
      parent: current,
    };
    current.children.push(element);
    if (selfClosing(element)) continue;
    if (RAW_TEXT_ELEMENTS.has(name)) {
      const end = lower.indexOf(`</${name}`, last);
      const stop = end === -1 ? html.length : end;
      if (stop > last) {
        element.children.push({ kind: 'other', raw: html.slice(last, stop), parent: element });
      }
      const close = end === -1 ? -1 : html.indexOf('>', end);
      last = close === -1 ? html.length : close + 1;
      token.lastIndex = last;
      continue;
    }
    current = element;
  }
  addRaw('text', html.slice(last));
  return root;
}

/** Visit every node below `root` in document order, without recursion. */
function walk(
  root: HtmlElement,
  enter: (node: HtmlNode) => 'skip' | 'stop' | void,
  leave?: (element: HtmlElement) => void,
): void {
  const stack: Array<{ node: HtmlNode; leaving: boolean }> = [];
  for (let i = root.children.length - 1; i >= 0; i--) {
    stack.push({ node: root.children[i], leaving: false });
  }
  while (stack.length) {
    const { node, leaving } = stack.pop()!;
    if (leaving) {
      leave?.(node as HtmlElement);
      continue;
    }
    const verdict = enter(node);
    if (verdict === 'stop') return;
    if (verdict === 'skip' || node.kind !== 'element') continue;
    stack.push({ node, leaving: true });
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push({ node: node.children[i], leaving: false });
    }
  }
}

function serialize(root: HtmlElement): string {
  const parts: string[] = [];
  walk(
    root,
    (node) => {
      if (node.kind !== 'element') {
        parts.push(node.raw);
        return;
      }
      parts.push(node.open);
      if (selfClosing(node)) return 'skip';
    },
    (element) => {
      parts.push(`</${element.name}>`);
    },
  );
  return parts.join('');
}

function findElement(root: HtmlElement, name: string): HtmlElement | null {
  let found: HtmlElement | null = null;
  walk(root, (node) => {
    if (node.kind === 'element' && node.name === name) {
      found = node;
      return 'stop';
    }
  });
  return found;
}

function isQuoteContainer(element: HtmlElement): boolean {
  const cls = ` ${(element.attrs.class ?? '').toLowerCase()} `;
  const id = (element.attrs.id ?? '').toLowerCase();
  const style = (element.attrs.style ?? '').toLowerCase().replace(/\s+/g, '');
  return (
    cls.includes(' gmail_quote ') || // Gmail
    (element.name === 'blockquote' && (element.attrs.type ?? '').toLowerCase() === 'cite') || // Apple Mail, Thunderbird
    cls.includes(' moz-cite-prefix ') || // Thunderbird attribution
    id === 'divrplyfwdmsg' || // Outlook on the web
    id === 'appendonsend' || // new Outlook
    cls.includes(' outlookmessageheader ') ||
    (element.name === 'div' && style.includes('border:none;border-top:solid')) // Outlook desktop header block
  );
}

function isQuoteText(node: HtmlRaw): boolean {
  return splitLines(decodeEntities(node.raw)).some(
    (line) =>
      MARKER_PATTERN.test(line) || ORIGINAL_MESSAGE_PATTERN.test(line) || WROTE_PATTERN.test(line),
  );
}

/** The first quote node in document order, or null. */
function firstQuoteNode(root: HtmlElement): HtmlNode | null {
  let found: HtmlNode | null = null;
  walk(root, (node) => {
    if (node.kind === 'element') {
      if (RAW_TEXT_ELEMENTS.has(node.name)) return 'skip';
      if (!isQuoteContainer(node)) return;
    } else if (node.kind !== 'text' || !isQuoteText(node)) {
      return;
    }
    found = node;
    return 'stop';
  });
  return found;
}

/** Remove a node and everything after it in document order, up to the root. */
function removeFrom(node: HtmlNode, root: HtmlElement): void {
  let current: HtmlNode = node;
  while (current !== root && current.parent) {
    const parent: HtmlElement = current.parent;
    const index = parent.children.indexOf(current);
    parent.children.splice(current === node ? index : index + 1);
    current = parent;
  }
}

/** Cut quoted history from an HTML body. */
export function stripQuotedHtml(html: string, keepWholeIfEmpty = true): string {
  if (html.trim() === '') return html;
  const document = parseHtml(html);
  // A full document (Outlook, Apple Mail): work inside its <body>.
  const root = findElement(document, 'body') ?? document;

  const start = firstQuoteNode(root);
  if (!start) return html;
  removeFrom(start, root);

  const kept = serialize(root).trimEnd();
  if (htmlToText(kept).trim() === '') return keepWholeIfEmpty ? html : '';
  return kept;
}

// ---------------------------------------------------------------------------
// HTML to text

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  copy: '\u00a9',
  reg: '\u00ae',
  euro: '\u20ac',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{1,10});/gi, (entity, body: string) => {
    if (body[0] === '#') {
      const code =
        body[1] === 'x' || body[1] === 'X'
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : entity;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
  });
}

/**
 * Plain text of an HTML body: line breaks for <br>, <hr> and block ends, no
 * markup, scripts, styles or head, entities decoded, runs of blank lines
 * collapsed. Used for an HTML-only emailed reply, since inbound replies are
 * stored as text here.
 */
export function htmlToText(html: string): string {
  const parts: string[] = [];
  walk(
    parseHtml(html),
    (node) => {
      if (node.kind === 'text') {
        parts.push(decodeEntities(node.raw));
      } else if (node.kind === 'element') {
        if (RAW_TEXT_ELEMENTS.has(node.name) || node.name === 'head') return 'skip';
        if (node.name === 'br' || node.name === 'hr') parts.push('\n');
      }
    },
    (element) => {
      if (BLOCK_ELEMENTS.has(element.name)) parts.push('\n');
    },
  );
  return parts
    .join('')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
