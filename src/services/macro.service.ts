import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Macro } from '../entities/macro.entity';
import { Department } from '../entities/department.entity';
import { Ticket } from '../entities/ticket.entity';
import { Reply } from '../entities/reply.entity';
import { TicketStatus } from '../entities/ticket-status.entity';
import { UserId } from '../config/user-id-column';
import { findStatusBySlugOrId } from './status-lookup';
import { solvedTimestamps } from '../entities/status-category';
import { TicketService } from './ticket.service';
import { AccessControlService } from '../access/access-control.service';
import { macroActionPermissions } from '../access/route-permissions';

const isMove = (action: Record<string, any>) =>
  action.type === 'department' || action.type === 'set_department';
/** The department the macro leaves the ticket in: its last move counts. */
const finalMove = (macro: Macro) => macro.actions.filter(isMove).pop();
const departmentOf = (move: Record<string, any>) =>
  move.value == null || move.value === '' ? null : Number(move.value);

@Injectable()
export class MacroService {
  constructor(
    @InjectRepository(Macro)
    private readonly macroRepo: Repository<Macro>,
    @InjectRepository(Ticket)
    private readonly ticketRepo: Repository<Ticket>,
    @InjectRepository(Reply)
    private readonly replyRepo: Repository<Reply>,
    @Optional() private readonly tickets?: TicketService,
    @Optional() private readonly access?: AccessControlService,
  ) {}

  async findAll(userId?: UserId): Promise<Macro[]> {
    const qb = this.macroRepo
      .createQueryBuilder('macro')
      .where('macro.isActive = :isActive', { isActive: true })
      .andWhere('(macro.scope = :shared OR macro.createdBy = :userId)', {
        shared: 'shared',
        userId: userId || 0,
      })
      .orderBy('macro.name', 'ASC');

    return qb.getMany();
  }

  async findById(id: number): Promise<Macro> {
    const macro = await this.macroRepo.findOne({ where: { id } });
    if (!macro) throw new NotFoundException(`Macro #${id} not found`);
    return macro;
  }

  async create(data: Partial<Macro>): Promise<Macro> {
    const macro = this.macroRepo.create(data);
    return this.macroRepo.save(macro);
  }

  async update(id: number, data: Partial<Macro>): Promise<Macro> {
    await this.findById(id);
    await this.macroRepo.update(id, data);
    return this.findById(id);
  }

  async delete(id: number): Promise<void> {
    const macro = await this.findById(id);
    await this.macroRepo.remove(macro);
  }

  /**
   * Applies a macro for the user. Every action is checked first, so a macro
   * with one they may not take, or an assignee who cannot take the ticket,
   * changes nothing.
   */
  async execute(macroId: number, ticketId: number, userId: UserId): Promise<Ticket> {
    const macro = await this.findById(macroId);
    // As in the list: active, and shared or the user's own.
    if (
      !macro.isActive ||
      (macro.scope !== 'shared' && String(macro.createdBy) !== String(userId))
    ) {
      throw new NotFoundException(`Macro #${macroId} not found`);
    }
    const ticket = await this.ticketRepo.findOne({ where: { id: ticketId } });
    if (!ticket) throw new NotFoundException(`Ticket #${ticketId} not found`);

    await this.authorize(macro, ticket, userId);

    const move = finalMove(macro);
    for (const action of macro.actions) {
      if (isMove(action) || (move && action.type === 'assign')) continue;
      await this.executeAction(ticket, action, userId);
    }
    if (move) {
      // Last, since it may take the ticket out of the user's sight, and with the
      // assignment, which was checked for the new department.
      const assign = macro.actions.filter((action) => action.type === 'assign').pop();
      const changes = {
        departmentId: departmentOf(move),
        ...(assign && { assigneeId: assign.value }),
      };
      if (this.tickets) await this.tickets.update(ticket.id, changes, userId);
      else await this.ticketRepo.update(ticket.id, changes);
    }

    // Increment usage count
    await this.macroRepo.update(macroId, { usageCount: () => 'usageCount + 1' });

    return this.ticketRepo.findOne({
      where: { id: ticketId },
      relations: { status: true, tags: true },
    });
  }

  private async authorize(macro: Macro, ticket: Ticket, userId: UserId): Promise<void> {
    if (this.access?.enabled()) {
      const granted = await this.access.userPermissions(userId);
      const statuses = this.ticketRepo.manager.getRepository(TicketStatus);
      for (const action of macro.actions) {
        const required = await macroActionPermissions(action, {
          status: (value) => findStatusBySlugOrId(statuses, value),
        });
        for (const slug of required) {
          if (!granted.includes(slug)) {
            throw new ForbiddenException(`You do not have the required permission: ${slug}`);
          }
        }
      }
    }
    const move = finalMove(macro);
    const departmentId = move && departmentOf(move);
    if (
      departmentId != null &&
      !(await this.ticketRepo.manager.getRepository(Department).existsBy({ id: departmentId }))
    ) {
      throw new BadRequestException('The department this macro names does not exist.');
    }
    for (const action of macro.actions) {
      if (action.type !== 'assign' || action.value == null || action.value === '') continue;
      if (
        this.tickets &&
        !(await this.tickets.canTake(ticket, action.value, userId, departmentId))
      ) {
        throw new BadRequestException('That user cannot be assigned this ticket.');
      }
    }
  }

  private async executeAction(
    ticket: Ticket,
    action: Record<string, any>,
    userId: UserId,
  ): Promise<void> {
    switch (action.type) {
      // escalated-laravel's action names, which the shared Macros screen saves.
      // `set_status` is the older name of `status`.
      case 'set_status':
      case 'status': {
        const status = await findStatusBySlugOrId(
          this.ticketRepo.manager.getRepository(TicketStatus),
          action.value,
        );
        if (!status) break;
        // Through TicketService, so a solved status stamps resolvedAt and the
        // status events go out as for any other status change.
        if (this.tickets) await this.tickets.update(ticket.id, { statusId: status.id }, userId);
        else
          await this.ticketRepo.update(ticket.id, {
            statusId: status.id,
            ...solvedTimestamps(ticket, status),
          });
        break;
      }
      case 'priority':
        await this.ticketRepo.update(ticket.id, { priority: action.value });
        break;
      case 'tags': {
        const raw = Array.isArray(action.value)
          ? action.value
          : String(action.value ?? '').split(',');
        const ids = raw.map((id: unknown) => Number(String(id).trim()));
        const wanted = ids.filter((id: number) => Number.isInteger(id) && id > 0);
        const current = await this.ticketRepo.findOne({
          where: { id: ticket.id },
          relations: { tags: true },
        });
        const have = new Set((current?.tags ?? []).map((tag) => tag.id));
        const add = [...new Set<number>(wanted)].filter((id) => !have.has(id));
        if (add.length) {
          await this.ticketRepo
            .createQueryBuilder()
            .relation(Ticket, 'tags')
            .of(ticket.id)
            .add(add);
        }
        break;
      }
      case 'reply':
        await this.replyRepo.save({
          ticketId: ticket.id,
          userId,
          body: action.value,
          type: 'reply',
          isInternal: false,
        });
        break;
      case 'note':
        await this.replyRepo.save({
          ticketId: ticket.id,
          userId,
          body: action.value,
          type: 'note',
          isInternal: true,
        });
        break;
      case 'set_priority':
        await this.ticketRepo.update(ticket.id, { priority: action.value });
        break;
      case 'assign':
        // Through TicketService, which checks again if the ticket moved meanwhile.
        if (this.tickets)
          await this.tickets.update(ticket.id, { assigneeId: action.value }, userId);
        else await this.ticketRepo.update(ticket.id, { assigneeId: action.value });
        break;
      case 'add_reply':
        await this.replyRepo.save({
          ticketId: ticket.id,
          userId,
          body: action.value,
          type: 'reply',
          isInternal: false,
        });
        break;
      case 'add_note':
        await this.replyRepo.save({
          ticketId: ticket.id,
          userId,
          body: action.value,
          type: 'note',
          isInternal: true,
        });
        break;
    }
  }
}
