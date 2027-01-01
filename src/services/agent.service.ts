import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, EntityManager, Repository, In, IsNull } from 'typeorm';
import { AgentProfile } from '../entities/agent-profile.entity';
import { AgentCapacity } from '../entities/agent-capacity.entity';
import { Skill } from '../entities/skill.entity';
import { AgentSkill } from '../entities/agent-skill.entity';
import { Ticket } from '../entities/ticket.entity';
import { comparableUserId, isStoredUserId, UserId } from '../config/user-id-column';
import { inTransaction } from './transaction';
import { exactly, isUniqueViolation, TwoFactorService } from './two-factor.service';

export interface AgentSkillAssignment {
  skillId: number;
  proficiency?: number;
}

/**
 * Without the columns in which earlier versions kept a two-factor enrolment. What is
 * left there is only moved or cleared: see `TwoFactorService`.
 */
function withoutTwoFactor(data: Partial<AgentProfile>): Partial<AgentProfile> {
  const {
    twoFactorEnabled: _twoFactorEnabled,
    twoFactorSecret: _twoFactorSecret,
    twoFactorRecoveryCodes: _twoFactorRecoveryCodes,
    ...rest
  } = data;
  return rest;
}

const changed = () =>
  new ConflictException('The agent profile has just been changed. Please try again.');

@Injectable()
export class AgentService {
  constructor(
    @InjectRepository(AgentProfile)
    private readonly profileRepo: Repository<AgentProfile>,
    @InjectRepository(AgentCapacity)
    private readonly capacityRepo: Repository<AgentCapacity>,
    @InjectRepository(Skill)
    private readonly skillRepo: Repository<Skill>,
    @InjectRepository(AgentSkill)
    private readonly agentSkillRepo: Repository<AgentSkill>,
    @InjectRepository(Ticket)
    private readonly ticketRepo: Repository<Ticket>,
    @Optional() private readonly twoFactor?: TwoFactorService,
  ) {}

  async findAll(): Promise<AgentProfile[]> {
    return this.profileRepo.find({
      relations: { departments: true },
      order: { displayName: 'ASC' },
    });
  }

  async findById(id: number): Promise<AgentProfile> {
    const profile = await this.profileRepo.findOne({
      where: { id },
      relations: { departments: true },
    });
    if (!profile) throw new NotFoundException(`Agent profile #${id} not found`);
    return profile;
  }

  async findByUserId(userId: UserId): Promise<AgentProfile> {
    const profile = await this.profileRepo.findOne({
      where: { userId: comparableUserId(userId) },
      relations: { departments: true },
    });
    if (!profile) throw new NotFoundException(`Agent profile for user #${userId} not found`);
    return profile;
  }

  async getSkillsForUser(userId: UserId): Promise<AgentSkill[]> {
    return this.agentSkillRepo.find({
      where: { userId: comparableUserId(userId) },
      relations: { skill: true },
    });
  }

  async create(data: Partial<AgentProfile>): Promise<AgentProfile> {
    // Without an ID, so this always inserts and never changes an existing profile.
    const { id: _id, ...values } = withoutTwoFactor(data);
    const profile = this.profileRepo.create(values);
    // With its capacity record or not at all: without one it is never offered a ticket.
    const saved = await inTransaction(this.profileRepo.manager, async (manager) => {
      const created = await manager.withRepository(this.profileRepo).save(profile);
      await manager
        .withRepository(this.capacityRepo)
        .save({ agentProfileId: created.id, maxTickets: 20, currentTickets: 0 });
      return created;
    }).catch(async (error) => {
      // It can also come from the departments.
      const exists =
        isUniqueViolation(error) && (await this.hasProfile(data.userId).catch(() => false));
      if (!exists) throw error;
      throw new ConflictException(`User #${data.userId} already has an agent profile`);
    });

    return this.current(saved.id);
  }

  async update(id: number, data: Partial<AgentProfile>): Promise<AgentProfile> {
    if (data.userId === null || data.userId === '') {
      throw new BadRequestException('An agent profile needs a user');
    }
    const { owner, roleId, enabled, secret } = await this.legacyTwoFactor(id);
    const { userId: next, ...changes } = withoutTwoFactor(data);
    if (next !== undefined && !isStoredUserId(next, owner)) {
      // What an earlier version kept here for the previous user is moved to their own
      // enrolment first, and is never handed to the next one.
      if (enabled && secret && !(await this.twoFactor?.confirmedFor(owner))) throw changed();
      // The role goes along unless one is sent, but not one given since it was read.
      const role = changes.roleId === undefined ? { roleId: roleId ?? IsNull() } : {};
      const given = await this.profileRepo.update(
        { id, userId: owner, ...role },
        {
          ...changes,
          userId: next,
          twoFactorEnabled: false,
          twoFactorSecret: null as any,
          twoFactorRecoveryCodes: null as any,
        },
      );
      if (given.affected === 0) throw changed();
    } else if (Object.keys(changes).length) {
      // Meant for the user that was sent: another request may give the profile away now.
      const criteria = next === undefined ? { id } : { id, userId: owner };
      const { affected } = await this.profileRepo.update(criteria, changes);
      // MySQL can also report 0 when the values were the same already.
      if (next !== undefined && affected === 0 && !(await this.has(criteria, changes))) {
        throw changed();
      }
    }
    if (next === undefined) return this.current(id);
    // It may have been given away since, also when there was nothing to write.
    return this.current(id, isStoredUserId(next, owner) ? owner : comparableUserId(next));
  }

  /** Whether the profile has these values as stored now. */
  private async has(
    criteria: FindOptionsWhere<AgentProfile>,
    values: Partial<AgentProfile>,
  ): Promise<boolean> {
    const where: Record<string, unknown> = { ...criteria };
    for (const [name, value] of Object.entries(values)) {
      if (value !== undefined) where[name] = value ?? IsNull();
    }
    return !!(await this.onPrimary((manager) =>
      manager.findOne(AgentProfile, { where, cache: false }),
    ));
  }

  private async hasProfile(user: UserId | undefined): Promise<boolean> {
    const userId = comparableUserId(user);
    const profile = await this.onPrimary((manager) =>
      manager.findOne(AgentProfile, { where: exactly({ userId }), cache: false }),
    );
    return !!profile;
  }

  /**
   * `findById`, but as stored now: from the primary and past the query cache.
   * With a user, only while it is theirs.
   */
  private async current(id: number, userId?: UserId): Promise<AgentProfile> {
    const profile = await this.onPrimary((manager) =>
      manager.findOne(AgentProfile, {
        where: exactly(userId === undefined ? { id } : { id, userId }),
        relations: { departments: true },
        cache: false,
      }),
    );
    if (!profile && userId !== undefined) throw changed();
    if (!profile) throw new NotFoundException(`Agent profile #${id} not found`);
    return profile;
  }

  /**
   * Whose profile it is now, and what an earlier version kept there for them. The user
   * ID is read as text: better-sqlite3 rounds a large bigint.
   */
  private async legacyTwoFactor(
    id: number,
  ): Promise<{ owner: string; roleId: number | null; enabled: unknown; secret: string | null }> {
    const row = await this.onPrimary((manager) => {
      const text = /mysql|mariadb/.test(manager.connection.options.type) ? 'CHAR' : 'VARCHAR(255)';
      return manager
        .createQueryBuilder(AgentProfile, 'profile')
        .select(`CAST(profile.userId AS ${text})`, 'owner')
        .addSelect('profile.roleId', 'roleId')
        .addSelect('profile.twoFactorEnabled', 'enabled')
        .addSelect('profile.twoFactorSecret', 'secret')
        .where('profile.id = :id', exactly({ id }))
        .cache(false)
        .getRawOne();
    });
    if (!row) throw new NotFoundException(`Agent profile #${id} not found`);
    return row;
  }

  private async onPrimary<T>(read: (manager: EntityManager) => Promise<T>): Promise<T> {
    const runner = this.profileRepo.manager.connection.createQueryRunner('master');
    try {
      return await read(runner.manager);
    } finally {
      await runner.release();
    }
  }

  /**
   * The profile, read in the transaction that changes its owner's rows: outside, SQLite
   * also shows an owner that another transaction has not committed.
   */
  private async owned(manager: EntityManager, id: number): Promise<AgentProfile> {
    const profile = await manager.withRepository(this.profileRepo).findOne({
      where: { id },
      relations: { departments: true },
    });
    if (!profile) throw new NotFoundException(`Agent profile #${id} not found`);
    return profile;
  }

  async delete(id: number): Promise<void> {
    await inTransaction(this.profileRepo.manager, async (manager) => {
      const profile = await this.owned(manager, id);
      await manager.withRepository(this.agentSkillRepo).delete({ userId: profile.userId });
      await manager.withRepository(this.profileRepo).remove(profile);
    });
  }

  /**
   * Replace the agent's skill set. Accepts plain skill IDs (uses default
   * proficiency 3) or `{ skillId, proficiency }` entries. The last entry for a
   * skill counts.
   */
  async setSkills(
    agentId: number,
    skills: number[] | AgentSkillAssignment[],
  ): Promise<AgentSkill[]> {
    await this.findById(agentId);

    const entries: AgentSkillAssignment[] = skills.map((entry) =>
      typeof entry === 'number' ? { skillId: entry } : entry,
    );
    const assignments = [...new Map(entries.map((entry) => [entry.skillId, entry])).values()];

    // Confirm every referenced skill exists before touching the join table
    const skillIds = assignments.map((a) => a.skillId);
    if (skillIds.length) {
      const found = await this.skillRepo.findBy({ id: In(skillIds) });
      if (found.length !== skillIds.length) {
        throw new NotFoundException(`One or more skills not found`);
      }
    }

    return inTransaction(this.agentSkillRepo.manager, async (manager) => {
      const profile = await this.owned(manager, agentId);
      const agentSkills = manager.withRepository(this.agentSkillRepo);
      const rows = assignments.map((a) =>
        agentSkills.create({
          userId: profile.userId,
          skillId: a.skillId,
          proficiency: a.proficiency ?? 3,
        }),
      );
      await agentSkills.delete({ userId: profile.userId });
      return agentSkills.save(rows);
    });
  }

  // Capacity management
  async getCapacity(agentProfileId: number): Promise<AgentCapacity> {
    let capacity = await this.capacityRepo.findOne({ where: { agentProfileId } });
    if (!capacity) {
      capacity = await this.capacityRepo.save({
        agentProfileId,
        maxTickets: 20,
        currentTickets: 0,
      });
    }
    return capacity;
  }

  async updateCapacity(
    agentProfileId: number,
    data: Partial<AgentCapacity>,
  ): Promise<AgentCapacity> {
    const capacity = await this.getCapacity(agentProfileId);
    await this.capacityRepo.update(capacity.id, data);
    return this.getCapacity(agentProfileId);
  }

  async recalculateCapacity(agentProfileId: number): Promise<AgentCapacity> {
    const profile = await this.findById(agentProfileId);
    const openTicketCount = await this.ticketRepo.count({
      where: { assigneeId: profile.userId, isMerged: false },
    });
    const urgentCount = await this.ticketRepo.count({
      where: { assigneeId: profile.userId, priority: 'urgent', isMerged: false },
    });

    await this.capacityRepo.update(
      { agentProfileId },
      { currentTickets: openTicketCount, currentUrgent: urgentCount },
    );

    return this.getCapacity(agentProfileId);
  }

  // Skill-based routing
  async findAvailableAgent(
    departmentId?: number,
    requiredSkillIds?: number[],
    priority?: string,
  ): Promise<AgentProfile | null> {
    const qb = this.profileRepo
      .createQueryBuilder('agent')
      .leftJoinAndSelect('agent.departments', 'departments')
      .leftJoin('escalated_agent_capacities', 'capacity', 'capacity.agentProfileId = agent.id')
      .where('agent.isActive = :isActive', { isActive: true })
      .andWhere('agent.isAvailable = :isAvailable', { isAvailable: true });

    if (departmentId) {
      qb.andWhere('departments.id = :departmentId', { departmentId });
    }

    if (requiredSkillIds?.length) {
      // Match agents whose userId has at least one of the required skills
      qb.innerJoin(
        AgentSkill,
        'agentSkill',
        'agentSkill.userId = agent.userId AND agentSkill.skillId IN (:...skillIds)',
        { skillIds: requiredSkillIds },
      );
    }

    // Respect capacity limits
    if (priority === 'urgent') {
      qb.andWhere('capacity.currentUrgent < capacity.maxUrgent');
    }
    qb.andWhere('capacity.currentTickets < capacity.maxTickets');

    // Prefer agents with least current tickets (round-robin-ish)
    qb.orderBy('capacity.currentTickets', 'ASC');

    return qb.getOne();
  }
}
