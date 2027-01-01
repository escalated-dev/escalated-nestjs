import { RecordCustomerPresenceInterceptor } from '../../interceptors/record-customer-presence.interceptor';
import {
  UseInterceptors,
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Req,
  ParseIntPipe,
  ForbiddenException,
  UseGuards,
  Inject,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { TicketService } from '../../services/ticket.service';
import { DepartmentService } from '../../services/department.service';
import { ReplyService } from '../../services/reply.service';
import { SatisfactionRatingService } from '../../services/satisfaction-rating.service';
import type { Reply } from '../../entities/reply.entity';
import { CreateTicketDto } from '../../dto/create-ticket.dto';
import { CreateReplyDto } from '../../dto/create-reply.dto';
import { EscalatedCustomerGuard } from '../../guards/escalated-route.guard';
import { numberField, optionalText } from '../../config/request-fields';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import { back, inertia } from '../../ui/inertia';
import { EscalatedUi } from '../../ui/inertia.interceptor';
import { wantsPage } from '../../ui/request';
import { routeUrl } from '../../ui/routes';
import { UiDataService } from '../../ui/ui-data.service';
import { publicReply, publicTicket } from '../../services/public-ticket';
import { customerFilters } from '../../ui/controllers/customer-ui.controller';
import { widgetDepartmentId } from '../widget/widget-input';
import { customerText, customerTicketInput } from './ticket-input';

/**
 * The customer ticket JSON API. With `ui.enabled`, the index, show and rate
 * routes also serve the customer screens to Inertia visits and browsers.
 */
@UseGuards(EscalatedCustomerGuard)
@Controller('escalated/customer/tickets')
@EscalatedUi()
@UseInterceptors(RecordCustomerPresenceInterceptor)
export class CustomerTicketController {
  constructor(
    private readonly ticketService: TicketService,
    private readonly replyService: ReplyService,
    private readonly satisfactionService: SatisfactionRatingService,
    private readonly departments: DepartmentService,
    @Optional() private readonly ui?: UiDataService,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options?: EscalatedModuleOptions,
  ) {}

  /** A ticket by numeric id or, as the screens link to it, by reference. */
  private async findTicket(id: string | number) {
    if (typeof id === 'number' || /^\d+$/.test(String(id))) {
      return this.ticketService.findById(Number(id));
    }
    if (this.ui) return this.ui.ticket(String(id));
    throw new NotFoundException('Ticket not found');
  }

  @Get()
  async index(@Req() req: any, @Query('page') page?: number): Promise<any> {
    const userId = req.user?.id;
    if (!userId) throw new ForbiddenException();

    if (this.ui && wantsPage(this.options, req)) {
      const filters = customerFilters(req.query ?? {});
      return inertia('Escalated/Customer/Index', {
        tickets: await this.ui.customerTicketList(
          { ...filters, page: req.query?.page },
          userId,
          routeUrl('escalated.customer.tickets.index'),
        ),
        filters,
      });
    }

    const { data, total } = await this.ticketService.findAll({
      requesterId: userId,
      page: page || 1,
    });
    return { data: data.map(publicTicket), total };
  }

  @Get(':id')
  async show(@Param('id') idOrReference: string | number, @Req() req: any): Promise<any> {
    const ticket = await this.findTicket(idOrReference);
    const id = ticket.id;
    const userId = req.user?.id;

    if (String(ticket.requesterId) !== String(userId)) {
      throw new ForbiddenException('You can only view your own tickets');
    }

    if (this.ui && wantsPage(this.options, req)) {
      return inertia('Escalated/Customer/Show', {
        ticket: await this.ui.customerTicket(ticket),
        custom_fields: await this.ticketService.customFieldValues(id),
      });
    }

    const [replies, chatContext, requesterTicketCount, relatedTickets] = await Promise.all([
      this.replyService.findByTicketId(id, false), // No internal notes
      this.ticketService.getChatContext(id),
      this.ticketService.getRequesterTicketCount(ticket.requesterId),
      this.ticketService.getRelatedTickets(id, userId),
    ]);

    // Exclude internal notes from chat messages for customer views
    const visible = (reply: Reply) => !reply.isInternal && reply.type !== 'note';
    const chatMessages = (chatContext?.chat_messages ?? []).filter(visible);
    const chat = chatContext?.chat_metadata;

    return {
      ticket: {
        ...publicTicket(ticket),
        chat_session_id: chatContext?.chat_session_id ?? null,
        chat_started_at: chatContext?.chat_started_at ?? null,
        chat_messages: chatMessages.map((reply) => publicReply(reply, userId)),
        chat_metadata: chat
          ? {
              visitor_name: chat.visitor_name,
              visitor_email: chat.visitor_email,
              status: chat.status,
              accepted_at: chat.accepted_at,
              ended_at: chat.ended_at,
            }
          : null,
        requester_ticket_count: requesterTicketCount,
        related_tickets: relatedTickets,
        custom_fields: await this.ticketService.customFieldValues(id),
      },
      replies: replies.filter(visible).map((reply) => publicReply(reply, userId)),
      // Staff history; kept as an empty list for clients that read it.
      activities: [],
    };
  }

  @Post()
  async create(@Body() dto: CreateTicketDto, @Req() req: any) {
    const userId = req.user?.id;
    if (!userId) throw new ForbiddenException();

    const input = customerTicketInput(dto);
    input.departmentId = await widgetDepartmentId(
      this.departments,
      dto.departmentId,
      'departmentId',
    );
    return publicTicket(
      await this.ticketService.create(input, userId, { customFieldsRequired: true }),
    );
  }

  @Post(':id/replies')
  async addReply(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateReplyDto,
    @Req() req: any,
  ) {
    const userId = req.user?.id;
    if (!userId) throw new ForbiddenException();

    const ticket = await this.ticketService.findById(id);
    if (String(ticket.requesterId) !== String(userId)) {
      throw new ForbiddenException('You can only reply to your own tickets');
    }

    // Customers can't create internal notes
    const reply = { body: customerText(dto, 'body'), type: 'reply', isInternal: false };
    return publicReply(await this.replyService.create(id, reply, userId), userId);
  }

  @Post(':id/rate')
  async rate(
    @Param('id') idOrReference: string | number,
    @Body() body: { rating?: unknown; comment?: unknown },
    @Req() req: any,
  ): Promise<any> {
    const userId = req.user?.id;
    if (!userId) throw new ForbiddenException();

    const ticket = await this.findTicket(idOrReference);
    const id = ticket.id;
    if (String(ticket.requesterId) !== String(userId)) {
      throw new ForbiddenException('You can only rate your own tickets');
    }

    const rating = await this.satisfactionService.create({
      ticketId: id,
      customerId: userId,
      rating: numberField(body?.rating),
      comment: optionalText(body?.comment),
    });
    if (wantsPage(this.options, req)) {
      return back(routeUrl('escalated.customer.tickets.show', { ticket: ticket.referenceNumber }), {
        success: 'Thank you for your feedback.',
      });
    }
    return rating;
  }
}
