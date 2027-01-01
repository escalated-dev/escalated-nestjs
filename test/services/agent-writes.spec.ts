import { DataSource } from 'typeorm';
import * as entities from '../../src/entities';
import { AgentCapacity, AgentProfile, AgentSkill, Skill, Ticket } from '../../src/entities';
import { inTransaction } from '../../src/services/transaction';
import { AgentService } from '../../src/services/agent.service';

jest.setTimeout(60000);

/** Writes in more than one step, on a database where the last step fails. */
describe('AgentService writes', () => {
  let source: DataSource;
  let service: AgentService;
  let skills: Skill[];

  beforeEach(async () => {
    source = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      synchronize: true,
      entities: Object.values(entities).filter((value) => typeof value === 'function'),
    });
    await source.initialize();
    const repo = (entity: any) => source.getRepository<any>(entity);
    service = new AgentService(
      repo(AgentProfile),
      repo(AgentCapacity),
      repo(Skill),
      repo(AgentSkill),
      repo(Ticket),
    );
    skills = await repo(Skill).save([
      { name: 'Billing', slug: 'billing' },
      { name: 'Shipping', slug: 'shipping' },
    ]);
  });

  afterEach(() => source.destroy());

  const failOn = (when: string, table: string) =>
    source.query(
      `CREATE TRIGGER fail BEFORE ${when} ON ${table} BEGIN SELECT RAISE(ABORT, 'no'); END`,
    );
  const skillsOf = async (userId: number) =>
    (await service.getSkillsForUser(userId)).map((row) => row.skillId);

  it('keeps the skills an agent has when the new ones cannot be saved', async () => {
    const agent = await service.create({ userId: 7, displayName: 'Ada' });
    await service.setSkills(agent.id, [skills[0].id]);
    await failOn('INSERT', 'escalated_agent_skills');

    await expect(service.setSkills(agent.id, [skills[1].id])).rejects.toThrow();
    expect(await skillsOf(7)).toEqual([skills[0].id]);
  });

  it('saves a skill sent twice once, and clears the skills for an empty list', async () => {
    const agent = await service.create({ userId: 7, displayName: 'Ada' });

    await service.setSkills(agent.id, [skills[0].id, skills[0].id]);
    expect(await skillsOf(7)).toEqual([skills[0].id]);

    expect(await service.setSkills(agent.id, [])).toEqual([]);
    expect(await skillsOf(7)).toEqual([]);
  });

  it('keeps the skills of an agent who cannot be deleted', async () => {
    const agent = await service.create({ userId: 7, displayName: 'Ada' });
    await service.setSkills(agent.id, [skills[0].id]);
    await failOn('DELETE', 'escalated_agent_profiles');

    await expect(service.delete(agent.id)).rejects.toThrow();
    expect(await skillsOf(7)).toEqual([skills[0].id]);
  });

  it.each([
    ['replaces', (id: number) => service.setSkills(id, [skills[1].id])],
    ['deletes', (id: number) => service.delete(id)],
  ])('%s the skills of the owner when a transfer is taken back', async (_name, change) => {
    const ada = await service.create({ userId: 7, displayName: 'Ada' });
    const ben = await service.create({ userId: 8, displayName: 'Ben' });
    await service.setSkills(ben.id, [skills[0].id]);
    await source.getRepository(AgentProfile).update(ben.id, { userId: 9 });

    let undo!: () => void;
    const gate = new Promise<void>((resolve) => (undo = resolve));
    const other = inTransaction(source.manager, async (manager) => {
      await manager.update(AgentProfile, ada.id, { userId: 8 });
      await gate;
      throw new Error('taken back');
    });
    while (Number((await service.findById(ada.id)).userId) !== 8)
      await new Promise((resolve) => setTimeout(resolve, 1));

    const done = change(ada.id);
    setTimeout(undo, 50);
    await expect(other).rejects.toThrow('taken back');
    await done;
    expect(await skillsOf(8)).toEqual([skills[0].id]);
  });

  it('creates no profile when its capacity cannot be saved', async () => {
    await failOn('INSERT', 'escalated_agent_capacities');

    await expect(service.create({ userId: 7, displayName: 'Ada' })).rejects.toThrow();
    expect(await source.getRepository(AgentProfile).count()).toBe(0);
  });
});
