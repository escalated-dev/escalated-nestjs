import type { ChatSession } from '../entities/chat-session.entity';
import type { Reply } from '../entities/reply.entity';
import type { Ticket } from '../entities/ticket.entity';
import type { UserId } from '../config/user-id-column';

/**
 * What a ticket's requester (or a guest on their own ticket or chat) may read,
 * as named fields: the customer JSON API and the live events they receive.
 * Staff ids, metadata, SLA data and storage paths are never among them.
 */

/** Ticket changes a requester may see, in `ticket:updated`. */
const PUBLIC_CHANGES = [
  'subject',
  'description',
  'status',
  'statusId',
  'priority',
  'ticketType',
  'departmentId',
  'tags',
];

export function publicTicket(ticket: Ticket) {
  return {
    id: ticket.id,
    referenceNumber: ticket.referenceNumber,
    subject: ticket.subject,
    description: ticket.description,
    priority: ticket.priority,
    channel: ticket.channel,
    ticketType: ticket.ticketType,
    statusId: ticket.statusId ?? null,
    status: ticket.status
      ? {
          id: ticket.status.id,
          name: ticket.status.name,
          slug: ticket.status.slug,
          color: ticket.status.color ?? null,
        }
      : null,
    departmentId: ticket.departmentId ?? null,
    department: ticket.department
      ? { id: ticket.department.id, name: ticket.department.name }
      : null,
    tags: (ticket.tags ?? []).map((tag) => ({ id: tag.id, name: tag.name })),
    requesterId: ticket.requesterId,
    requester_name: ticket.requester_name ?? null,
    requester_email: ticket.requester_email ?? null,
    last_reply_at: ticket.last_reply_at ?? null,
    last_reply_author: publicAuthorName(ticket.last_reply_author, ticket.requesterId),
    is_live_chat: ticket.is_live_chat === true,
    resolvedAt: ticket.resolvedAt ?? null,
    closedAt: ticket.closedAt ?? null,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  };
}

/** A public reply. Only the requester's own replies keep their author's id. */
export function publicReply(reply: Reply, requesterId: UserId | null | undefined) {
  const own = requesterId != null && String(reply.userId) === String(requesterId);
  const author = (reply as Reply & { author?: { name?: string } | null }).author;
  return {
    id: reply.id,
    ticketId: reply.ticketId,
    userId: own ? reply.userId : null,
    body: reply.body,
    type: reply.type,
    isInternal: false,
    ...(author === undefined
      ? {}
      : {
          author: author
            ? { id: own ? reply.userId : null, name: publicAuthorName(author.name, requesterId) }
            : null,
          authorName: publicAuthorName(author?.name, requesterId),
        }),
    attachments: (reply.attachments ?? []).map((attachment) => ({
      id: attachment.id,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      fileSize: attachment.fileSize,
      url: attachment.url ?? `/escalated/attachments/${attachment.id}/download`,
      createdAt: attachment.createdAt,
    })),
    createdAt: reply.createdAt,
    updatedAt: reply.updatedAt,
  };
}

export function publicChatSession(session: ChatSession) {
  return {
    id: session.id,
    ticketId: session.ticketId,
    visitorName: session.visitorName,
    status: session.status,
    acceptedAt: session.acceptedAt ?? null,
    endedAt: session.endedAt ?? null,
    createdAt: session.createdAt,
  };
}

export function publicChanges(changes: Record<string, unknown> | null | undefined) {
  return Object.fromEntries(
    Object.entries(changes ?? {}).filter(([field]) => PUBLIC_CHANGES.includes(field)),
  );
}

/** The fallback name `User #12` holds a staff id, unless it is the requester's own. */
function publicAuthorName(
  name: string | null | undefined,
  requesterId: UserId | null | undefined,
): string | null {
  if (!name) return null;
  return name.startsWith('User #') && name !== `User #${requesterId}` ? 'Support' : name;
}
