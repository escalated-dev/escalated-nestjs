import {
  Controller,
  Body,
  Req,
  Param,
  Query,
  UseGuards,
  Get,
  Post,
  Patch,
  Delete,
  HttpCode,
  UnprocessableEntityException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ApiTokenAbility } from '../../guards/api-token.guard';
import { StaffApiGuard } from '../../guards/staff-api.guard';
import { Ticket, TicketStatus, Department } from '../../entities';
import { isSolvedStatus } from '../../entities/status-category';
import { TicketService } from '../../services/ticket.service';
import { ReplyService } from '../../services/reply.service';
import { MacroService } from '../../services/macro.service';
import { findStatusBySlugOrId } from '../../services/status-lookup';
import { TicketActionRegistry } from '../../services/ticket-action-registry.service';
import { UiDataService } from '../../ui/ui-data.service';
import { serializeReply } from '../../ui/serializers';

function invalid(key: string): never {
  throw new UnprocessableEntityException({
    message: 'The given data was invalid.',
    errors: { [key]: ['Invalid value.'] },
  });
}
function integer(q: Record<string, string>, key: string, fallback: number, max = 2147483647) {
  if (q[key] === undefined) return fallback;
  if (
    typeof q[key] !== 'string' ||
    !/^\d+$/.test(q[key]) ||
    Number(q[key]) < 1 ||
    Number(q[key]) > max
  )
    invalid(key);
  return Number(q[key]);
}
function fields(t: Ticket, row: any) {
  return {
    ...row,
    priority_label: t.priority.charAt(0).toUpperCase() + t.priority.slice(1),
    sla_breached: t.slaBreached || t.slaFirstResponseBreached || t.slaResolutionBreached || false,
    last_customer_reply_at: t.lastCustomerActivityAt ?? null,
    last_reply_at: row.latest_reply?.created_at ?? row.last_reply_at ?? null,
  };
}

@Controller('escalated/api/v1')
@UseGuards(StaffApiGuard)
@ApiTokenAbility('agent')
export class StaffApiController {
  constructor(
    private readonly db: DataSource,
    private readonly ui: UiDataService,
    private readonly tickets: TicketService,
    private readonly replies: ReplyService,
    private readonly macros: MacroService,
    private readonly actions: TicketActionRegistry,
  ) {}

  @Get('tickets')
  async list(@Req() req: any, @Query() q: Record<string, string>) {
    req.requireStaff('ticket.view');
    const page = integer(q, 'page', 1),
      per_page = integer(q, 'per_page', 15, 100);
    if (
      q.updated_since !== undefined &&
      (!Number.isFinite(Date.parse(q.updated_since)) || typeof q.updated_since !== 'string')
    )
      invalid('updated_since');
    const result = await this.ui.ticketList(
      { ...q, page, per_page },
      req.apiUserId,
      req.path,
      {},
      async (rows, data) => {
        rows.forEach((t, i) => Object.assign(data[i], fields(t, data[i])));
      },
    );
    return {
      data: result.data,
      meta: {
        current_page: page,
        per_page,
        total: result.total,
        last_page: Math.max(1, Math.ceil(result.total / per_page)),
      },
    };
  }

  private async detail(req: any, t: Ticket) {
    const [row] = await this.ui.serializeTickets([t]);
    const replies = await this.replies.findByTicketId(t.id, true);
    const users = await this.ui.directory(replies.map((r) => r.userId));
    return {
      data: {
        ...fields(t, row),
        channel: t.channel || 'web',
        metadata: t.metadata ?? null,
        external_reference: t.metadata?.external_reference ?? null,
        requester: {
          ...row.requester,
          kind: t.contactId ? 'contact' : t.requesterId ? 'user' : 'guest',
          id: t.contactId ?? t.requesterId ?? null,
        },
        replies: replies.map((r) => serializeReply(r, users)),
        is_following: await this.ui.isFollowing(t.id, req.apiUserId),
        followers_count: await this.ui.followerCount(t.id),
        custom_actions: this.actions.forTicket(t, { id: req.apiUserId }),
        sla: {
          first_response_due_at: t.firstResponseDueAt ?? null,
          first_response_at: t.firstRespondedAt ?? null,
          first_response_breached: row.sla_first_response_breached,
          resolution_due_at: t.resolutionDueAt ?? null,
          resolution_breached: row.sla_resolution_breached,
        },
      },
    };
  }

  @Get('tickets/:ref')
  async show(@Req() req: any, @Param('ref') ref: string) {
    req.requireStaff('ticket.view');
    return this.detail(req, await this.ui.ticket(ref));
  }

  @Post('tickets')
  async create(@Req() req: any, @Body() body: any) {
    req.requireStaff('ticket.create', 'ticket.view');
    for (const key of ['subject', 'description'])
      if (
        typeof body?.[key] !== 'string' ||
        !body[key].trim() ||
        body[key].length > (key === 'subject' ? 255 : 65535)
      )
        invalid(key);
    if (
      body.priority !== undefined &&
      !['low', 'medium', 'high', 'urgent', 'critical'].includes(body.priority)
    )
      invalid('priority');
    if (
      body.ticket_type !== undefined &&
      !['question', 'problem', 'incident', 'task'].includes(body.ticket_type)
    )
      invalid('ticket_type');
    if (
      body.metadata != null &&
      (typeof body.metadata !== 'object' || Array.isArray(body.metadata))
    )
      invalid('metadata');
    if (
      body.external_reference != null &&
      (typeof body.external_reference !== 'string' || body.external_reference.length > 255)
    )
      invalid('external_reference');
    const metadata =
      body.external_reference == null
        ? body.metadata
        : { ...body.metadata, external_reference: body.external_reference };
    const result = await this.tickets.create(
      {
        metadata,
        subject: body.subject,
        description: body.description,
        ticketType: body.ticket_type,
        priority: body.priority,
        channel: 'api',
        custom_fields: body.custom_fields,
      },
      req.apiUserId,
      { customFieldsRequired: true },
    );
    return this.detail(req, await this.tickets.findById(result.id));
  }

  @Delete('tickets/:ref')
  @ApiTokenAbility('admin')
  async remove(@Req() req: any, @Param('ref') ref: string) {
    req.requireStaff('ticket.delete');
    await this.tickets.delete((await this.ui.ticket(ref)).id);
    return { message: 'Ticket deleted.' };
  }

  @Post('tickets/:ref/reply')
  async reply(@Req() req: any, @Param('ref') ref: string, @Body() body: any) {
    if (typeof body?.body !== 'string' || !body.body.trim()) invalid('body');
    if (body.is_internal_note !== undefined && typeof body.is_internal_note !== 'boolean')
      invalid('is_internal_note');
    const internal = body.is_internal_note === true;
    req.requireStaff(internal ? 'reply.create_internal' : 'reply.create');
    const ticket = await this.ui.ticket(ref);
    const reply = await this.replies.create(
      ticket.id,
      { body: body.body, isInternal: internal, type: internal ? 'note' : 'reply' },
      req.apiUserId,
    );
    return { data: serializeReply(reply, await this.ui.directory([req.apiUserId])) };
  }

  private async checkedStatus(req: any, value: unknown) {
    if (typeof value !== 'string' && typeof value !== 'number') invalid('status');
    const status = await findStatusBySlugOrId(this.db.getRepository(TicketStatus), value);
    if (!status || status.slug === 'live') invalid('status');
    if (isSolvedStatus(status) || status.slug === 'reopened') req.requireStaff('ticket.close');
    return status;
  }

  @Patch('tickets/:ref/status')
  async status(@Req() req: any, @Param('ref') ref: string, @Body('status') value: string) {
    req.requireStaff('ticket.edit');
    const status = await this.checkedStatus(req, value);
    await this.tickets.update(
      (await this.ui.ticket(ref)).id,
      { statusId: status.id },
      req.apiUserId,
    );
    return { message: 'Status updated.', status: status.slug };
  }

  @Patch('tickets/:ref/priority')
  async priority(@Req() req: any, @Param('ref') ref: string, @Body('priority') priority: string) {
    req.requireStaff('ticket.edit');
    if (!['low', 'medium', 'high', 'urgent', 'critical'].includes(priority)) invalid('priority');
    await this.tickets.update((await this.ui.ticket(ref)).id, { priority }, req.apiUserId);
    return { message: 'Priority updated.', priority };
  }

  @Post('tickets/:ref/assign')
  @HttpCode(200)
  async assign(@Req() req: any, @Param('ref') ref: string, @Body('agent_id') id: string) {
    req.requireStaff('ticket.assign');
    const ticket = await this.ui.ticket(ref);
    const agent = (await this.ui.assignableAgents(ticket)).find((a) => String(a.id) === String(id));
    if (!agent) invalid('agent_id');
    await this.tickets.update(ticket.id, { assigneeId: agent.id }, req.apiUserId);
    return { message: 'Ticket assigned.' };
  }

  @Post('tickets/:ref/macro')
  @HttpCode(200)
  async macro(@Req() req: any, @Param('ref') ref: string, @Body('macro_id') id: unknown) {
    req.requireStaff('ticket.edit', 'macro.view');
    const ticket = await this.ui.ticket(ref);
    const wanted = typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : id;
    if (!Number.isSafeInteger(wanted)) invalid('macro_id');
    // Unknown, or neither shared nor the caller's: the same 404 either way.
    const macro = (await this.ui.macros(req.apiUserId)).find((m) => m.id === wanted);
    if (!macro) throw new NotFoundException({ message: 'Macro not found.' });
    for (const action of macro.actions) {
      if (['set_status', 'status'].includes(action.type))
        await this.checkedStatus(req, action.value);
      if (['note', 'add_note'].includes(action.type)) req.requireStaff('reply.create_internal');
      if (['reply', 'add_reply'].includes(action.type)) req.requireStaff('reply.create');
      if (action.type === 'assign') {
        req.requireStaff('ticket.assign');
        if (
          !(await this.ui.assignableAgents(ticket)).some(
            (a) => String(a.id) === String(action.value),
          )
        )
          throw new ForbiddenException();
      }
    }
    await this.macros.execute(macro.id, ticket.id, req.apiUserId);
    return { message: `Macro "${macro.name}" applied.` };
  }

  @Get('agents')
  async agents(@Req() req: any) {
    req.requireStaff('ticket.view');
    return { data: await this.ui.agentOptions() };
  }
  @Get('departments')
  async departments(@Req() req: any) {
    req.requireStaff('ticket.view');
    const rows = await this.db.getRepository(Department).findBy({ isActive: true });
    return {
      data: rows.map((d) => ({
        id: d.id,
        name: d.name,
        description: d.description ?? null,
        is_active: d.isActive,
      })),
    };
  }
  @Get('macros')
  async listMacros(@Req() req: any) {
    req.requireStaff('macro.view');
    return {
      data: (await this.ui.macros(req.apiUserId)).map((m, order) => ({
        id: m.id,
        name: m.name,
        actions: m.actions,
        order,
      })),
    };
  }
  @Get('canned-responses')
  async canned(@Req() req: any) {
    req.requireStaff('macro.view');
    return {
      data: (await this.ui.cannedResponses(req.apiUserId)).map((c) => ({
        id: c.id,
        title: c.title,
        body: c.content,
      })),
    };
  }
}
