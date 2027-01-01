import { DataSource } from 'typeorm';
import * as entities from '../../src/entities';
import { AgentProfile, AgentSkill, Department, Skill, Tag } from '../../src/entities';
import { inTransaction } from '../../src/services/transaction';
import { SkillService } from '../../src/services/skill.service';

jest.setTimeout(60000);

/** Writes in more than one step, on a database where the last step fails. */
describe('SkillService writes', () => {
  let source: DataSource;
  let service: SkillService;

  beforeEach(async () => {
    source = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      synchronize: true,
      entities: Object.values(entities).filter((value) => typeof value === 'function'),
    });
    await source.initialize();
    const repo = (entity: any) => source.getRepository<any>(entity);
    service = new SkillService(
      repo(Skill),
      repo(AgentSkill),
      repo(Tag),
      repo(Department),
      repo(AgentProfile),
    );
  });

  afterEach(() => source.destroy());

  const failOn = (when: string, table: string) =>
    source.query(
      `CREATE TRIGGER fail BEFORE ${when} ON ${table} BEGIN SELECT RAISE(ABORT, 'no'); END`,
    );
  const stored = () => source.getRepository(Skill).find({ relations: { agentSkills: true } });
  const billing = { name: 'Billing', agents: [{ userId: 7, proficiency: 4 }] };

  it('creates no skill when its agents cannot be saved', async () => {
    await failOn('INSERT', 'escalated_agent_skills');

    await expect(service.create(billing)).rejects.toThrow();
    expect(await stored()).toEqual([]);
  });

  it('keeps the skill and its agents when a change cannot be saved', async () => {
    const skill = await service.create(billing);
    await failOn('INSERT', 'escalated_agent_skills');

    const change = { name: 'Invoices', agents: [{ userId: 8, proficiency: 2 }] };
    await expect(service.update(skill.id, change)).rejects.toThrow();
    const [kept] = await stored();
    expect(kept.name).toBe('Billing');
    expect(kept.agentSkills.map((row) => Number(row.userId))).toEqual([7]);
  });

  it('keeps the agents of a skill that cannot be deleted', async () => {
    const skill = await service.create(billing);
    await failOn('DELETE', 'escalated_skills');

    await expect(service.delete(skill.id)).rejects.toThrow();
    expect((await stored())[0].agentSkills).toHaveLength(1);
  });

  it('does not keep a change that another transaction takes back', async () => {
    const skill = await service.create(billing);
    let undo!: () => void;
    const gate = new Promise<void>((resolve) => (undo = resolve));
    const other = inTransaction(source.manager, async (manager) => {
      await manager.update(Skill, skill.id, { name: 'Draft name' });
      await gate;
      throw new Error('taken back');
    });
    while ((await stored())[0].name !== 'Draft name') await new Promise((r) => setTimeout(r, 1));

    const update = service.update(skill.id, { agents: [{ userId: 8, proficiency: 2 }] });
    setTimeout(undo, 50);
    await expect(other).rejects.toThrow('taken back');
    await update;
    expect((await stored())[0].name).toBe('Billing');
  });

  it('saves an agent sent twice once, with the last proficiency', async () => {
    const agents = [
      { userId: 7, proficiency: 2 },
      { userId: '007', proficiency: 5 },
    ];
    const skill = await service.create({ name: 'Billing', agents });
    expect(skill.agentSkills.map((row) => row.proficiency)).toEqual([5]);
  });
});
