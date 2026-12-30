import { Controller, Get, Post, Param, Body, Req, ParseIntPipe, UseGuards } from '@nestjs/common';
import { SideConversationService } from '../../services/side-conversation.service';
import { EscalatedAgentGuard } from '../../guards/escalated-route.guard';
import { requireUserId } from '../../config/request-user';

@UseGuards(EscalatedAgentGuard)
@Controller('escalated/agent/tickets/:ticketId/side-conversations')
export class AgentSideConversationController {
  constructor(private readonly sideConversationService: SideConversationService) {}

  @Get()
  async list(@Param('ticketId', ParseIntPipe) ticketId: number) {
    return this.sideConversationService.findByTicket(ticketId);
  }

  @Post()
  async create(
    @Param('ticketId', ParseIntPipe) ticketId: number,
    @Body() body: { subject: string; body: string; participants?: number[] },
    @Req() req: any,
  ) {
    const userId = requireUserId(req);
    return this.sideConversationService.create({
      ticketId,
      subject: body.subject,
      body: body.body,
      createdBy: userId,
      participants: body.participants,
    });
  }

  @Post(':id/replies')
  async addReply(
    @Param('ticketId', ParseIntPipe) ticketId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body('body') body: string,
    @Req() req: any,
  ) {
    const userId = requireUserId(req);
    return this.sideConversationService.addReply(id, userId, body, ticketId);
  }

  @Post(':id/close')
  async close(
    @Param('ticketId', ParseIntPipe) ticketId: number,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.sideConversationService.close(id, ticketId);
  }

  @Post(':id/reopen')
  async reopen(
    @Param('ticketId', ParseIntPipe) ticketId: number,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.sideConversationService.reopen(id, ticketId);
  }
}
