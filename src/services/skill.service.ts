import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { Skill } from '../entities/skill.entity';
import { AgentSkill } from '../entities/agent-skill.entity';
import { Tag } from '../entities/tag.entity';
import { Department } from '../entities/department.entity';
import { AgentProfile } from '../entities/agent-profile.entity';
import { CreateSkillDto } from '../dto/admin/create-skill.dto';
import { UpdateSkillDto } from '../dto/admin/update-skill.dto';
import { AgentSkillEntryDto } from '../dto/admin/agent-skill.dto';
import { userIdKey, UserId } from '../config/user-id-column';
import { inTransaction } from './transaction';

export interface SkillListItem {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  agentsCount: number;
  routingTagsCount: number;
  routingDepartmentsCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface SkillEditPayload {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  routingTagIds: number[];
  routingDepartmentIds: number[];
  agents: Array<{ userId: UserId; proficiency: number }>;
  createdAt: Date;
  updatedAt: Date;
}

export interface SkillFormContext {
  availableTags: Array<{ id: number; name: string }>;
  availableDepartments: Array<{ id: number; name: string }>;
  availableAgents: Array<{ id: UserId; name: string; email: string }>;
}

@Injectable()
export class SkillService {
  constructor(
    @InjectRepository(Skill)
    private readonly skillRepo: Repository<Skill>,
    @InjectRepository(AgentSkill)
    private readonly agentSkillRepo: Repository<AgentSkill>,
    @InjectRepository(Tag)
    private readonly tagRepo: Repository<Tag>,
    @InjectRepository(Department)
    private readonly departmentRepo: Repository<Department>,
    @InjectRepository(AgentProfile)
    private readonly agentProfileRepo: Repository<AgentProfile>,
  ) {}

  async findAll(): Promise<Skill[]> {
    return this.skillRepo.find({ order: { name: 'ASC' } });
  }

  async findById(id: number): Promise<Skill> {
    const skill = await this.skillRepo.findOne({ where: { id } });
    if (!skill) throw new NotFoundException(`Skill #${id} not found`);
    return skill;
  }

  async listForAdmin(): Promise<SkillListItem[]> {
    const skills = await this.skillRepo.find({
      relations: { routingTags: true, routingDepartments: true, agentSkills: true },
      order: { name: 'ASC' },
    });

    return skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      slug: skill.slug,
      description: skill.description,
      agentsCount: skill.agentSkills?.length ?? 0,
      routingTagsCount: skill.routingTags?.length ?? 0,
      routingDepartmentsCount: skill.routingDepartments?.length ?? 0,
      createdAt: skill.createdAt,
      updatedAt: skill.updatedAt,
    }));
  }

  async findForEdit(id: number): Promise<SkillEditPayload> {
    const skill = await this.skillRepo.findOne({
      where: { id },
      relations: { routingTags: true, routingDepartments: true, agentSkills: true },
    });
    if (!skill) throw new NotFoundException(`Skill #${id} not found`);

    return {
      id: skill.id,
      name: skill.name,
      slug: skill.slug,
      description: skill.description,
      routingTagIds: (skill.routingTags ?? []).map((t) => t.id),
      routingDepartmentIds: (skill.routingDepartments ?? []).map((d) => d.id),
      agents: (skill.agentSkills ?? []).map((a) => ({
        userId: a.userId,
        proficiency: a.proficiency,
      })),
      createdAt: skill.createdAt,
      updatedAt: skill.updatedAt,
    };
  }

  async getFormContext(): Promise<SkillFormContext> {
    const [tags, departments, agents] = await Promise.all([
      this.tagRepo.find({ order: { name: 'ASC' } }),
      this.departmentRepo.find({ where: { isActive: true }, order: { name: 'ASC' } }),
      this.agentProfileRepo.find({
        where: { isActive: true },
        order: { displayName: 'ASC' },
      }),
    ]);

    return {
      availableTags: tags.map((t) => ({ id: t.id, name: t.name })),
      availableDepartments: departments.map((d) => ({ id: d.id, name: d.name })),
      availableAgents: agents.map((a) => ({
        id: a.userId,
        name: a.displayName ?? `Agent #${a.userId}`,
        email: '',
      })),
    };
  }

  /**
   * What the admin skill screens offer and accept: every tag (with its
   * colour) and department, and the active agents, as escalated-laravel's
   * SkillController::formPayload() lists them.
   */
  async screenReferences(): Promise<{
    tags: Array<{ id: number; name: string; color: string | null }>;
    departments: Array<{ id: number; name: string }>;
    agents: Array<{ userId: UserId; name: string | null }>;
  }> {
    const [tags, departments, agents] = await Promise.all([
      this.tagRepo.find({ order: { name: 'ASC' } }),
      this.departmentRepo.find({ order: { name: 'ASC' } }),
      this.agentProfileRepo.find({ where: { isActive: true }, order: { displayName: 'ASC' } }),
    ]);
    return {
      tags: tags.map((t) => ({ id: t.id, name: t.name, color: t.color ?? null })),
      departments: departments.map((d) => ({ id: d.id, name: d.name })),
      agents: agents.map((a) => ({ userId: a.userId, name: a.displayName ?? null })),
    };
  }

  /** Whether another skill already has this name (case-insensitive). */
  async nameTaken(name: string, exceptId?: number): Promise<boolean> {
    const qb = this.skillRepo
      .createQueryBuilder('skill')
      .where('LOWER(skill.name) = LOWER(:name)', { name });
    if (exceptId != null) qb.andWhere('skill.id != :exceptId', { exceptId });
    return (await qb.getCount()) > 0;
  }

  /** A slug for `name` that no other skill has. */
  async uniqueSlug(name: string, exceptId?: number): Promise<string> {
    const base = this.slugify(name) || 'skill';
    let slug = base;
    for (let n = 2; ; n += 1) {
      const existing = await this.skillRepo.findOne({ where: { slug } });
      if (!existing || existing.id === exceptId) return slug;
      slug = `${base}-${n}`;
    }
  }

  async create(dto: CreateSkillDto): Promise<Skill> {
    const skill = this.skillRepo.create({
      name: dto.name,
      slug: dto.slug ?? this.slugify(dto.name),
      description: dto.description ?? null,
    });

    const saved = await inTransaction(this.skillRepo.manager, async (manager) => {
      skill.routingTags = await this.resolveTags(manager, dto.routingTagIds);
      skill.routingDepartments = await this.resolveDepartments(manager, dto.routingDepartmentIds);
      const created = await manager.withRepository(this.skillRepo).save(skill);
      await this.syncAgents(manager, created.id, dto.agents ?? []);
      return created;
    });

    return this.skillRepo.findOne({
      where: { id: saved.id },
      relations: { routingTags: true, routingDepartments: true, agentSkills: true },
    });
  }

  async update(id: number, dto: UpdateSkillDto): Promise<Skill> {
    await inTransaction(this.skillRepo.manager, async (manager) => {
      // Read in here: outside, SQLite also shows what another transaction has not committed.
      const skills = manager.withRepository(this.skillRepo);
      const skill = await skills.findOne({
        where: { id },
        relations: { routingTags: true, routingDepartments: true },
      });
      if (!skill) throw new NotFoundException(`Skill #${id} not found`);

      if (dto.name !== undefined) skill.name = dto.name;
      if (dto.slug !== undefined) skill.slug = dto.slug;
      if (dto.description !== undefined) skill.description = dto.description;

      if (dto.routingTagIds !== undefined) {
        skill.routingTags = await this.resolveTags(manager, dto.routingTagIds);
      }
      if (dto.routingDepartmentIds !== undefined) {
        skill.routingDepartments = await this.resolveDepartments(manager, dto.routingDepartmentIds);
      }

      await skills.save(skill);
      if (dto.agents !== undefined) await this.syncAgents(manager, id, dto.agents);
    });

    return this.skillRepo.findOne({
      where: { id },
      relations: { routingTags: true, routingDepartments: true, agentSkills: true },
    });
  }

  async delete(id: number): Promise<void> {
    await inTransaction(this.skillRepo.manager, async (manager) => {
      const skills = manager.withRepository(this.skillRepo);
      const skill = await skills.findOne({ where: { id } });
      if (!skill) throw new NotFoundException(`Skill #${id} not found`);
      await manager.withRepository(this.agentSkillRepo).delete({ skillId: id });
      await skills.remove(skill);
    });
  }

  private async resolveTags(manager: EntityManager, ids?: number[]): Promise<Tag[]> {
    if (!ids?.length) return [];
    return manager.withRepository(this.tagRepo).findBy({ id: In(ids) });
  }

  private async resolveDepartments(manager: EntityManager, ids?: number[]): Promise<Department[]> {
    if (!ids?.length) return [];
    return manager.withRepository(this.departmentRepo).findBy({ id: In(ids) });
  }

  /** Replaces the skill's agents. The last entry for an agent counts. */
  private async syncAgents(
    manager: EntityManager,
    skillId: number,
    agents: AgentSkillEntryDto[],
  ): Promise<void> {
    const agentSkills = manager.withRepository(this.agentSkillRepo);
    await agentSkills.delete({ skillId });
    if (!agents.length) return;

    const byUser = new Map(agents.map((agent) => [userIdKey(agent.userId), agent]));
    const rows = [...byUser.values()].map((agent) =>
      agentSkills.create({
        skillId,
        userId: agent.userId,
        proficiency: agent.proficiency,
      }),
    );
    await agentSkills.save(rows);
  }

  private slugify(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
  }
}
