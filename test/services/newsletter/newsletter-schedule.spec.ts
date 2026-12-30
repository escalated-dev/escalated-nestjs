import { UnprocessableEntityException } from '@nestjs/common';
import { TestingModule } from '@nestjs/testing';
import { DataSource, Not } from 'typeorm';
import { AdminNewsletterController } from '../../../src/controllers/newsletter/admin-newsletter.controller';
import { Contact } from '../../../src/entities';
import {
  Newsletter,
  NewsletterDelivery,
  NewsletterList,
  NewsletterListMember,
} from '../../../src/entities/newsletter';
import { EscalatedSchedulerService } from '../../../src/scheduling/escalated-scheduler.service';
import { ContactSegmentResolverService } from '../../../src/services/newsletter/contact-segment-resolver.service';
import { NewsletterDispatcherService } from '../../../src/services/newsletter/newsletter-dispatcher.service';
import { NewsletterPlannerService } from '../../../src/services/newsletter/newsletter-planner.service';
import { NewsletterRendererService } from '../../../src/services/newsletter/newsletter-renderer.service';
import { inTransaction } from '../../../src/services/transaction';
import { bootEscalatedModule } from '../../integration/boot-escalated-module';

jest.setTimeout(60000);

describe('starting a newsletter', () => {
  let app: TestingModule;
  let source: DataSource;
  let list: NewsletterList;

  const due = () =>
    source.getRepository(Newsletter).save({
      subject: 'News',
      from_email: 'news@example.com',
      target_list_id: list.id,
      status: 'scheduled',
      scheduled_at: new Date(Date.now() - 60_000),
    } as Partial<Newsletter>);
  const state = async (id: number) => ({
    status: (await source.getRepository(Newsletter).findOneByOrFail({ id })).status,
    deliveries: await source.getRepository(NewsletterDelivery).countBy({ newsletter_id: id }),
  });
  const run = () => app.get(EscalatedSchedulerService, { strict: false }).runNewsletters();

  beforeAll(async () => {
    app = await bootEscalatedModule({ escalated: { enableNewsletters: true } });
    source = app.get(DataSource);
    await source.initialize();
    // SQLite numbers rows only in an INTEGER key.
    source.getMetadata(NewsletterDelivery).primaryColumns[0].type = 'integer';
    await source.synchronize();
    list = await source
      .getRepository(NewsletterList)
      .save({ name: 'All', kind: 'static' } as Partial<NewsletterList>);
    for (const email of ['a@example.com', 'b@example.com']) {
      const contact = await source.getRepository(Contact).save({ email } as Partial<Contact>);
      await source
        .getRepository(NewsletterListMember)
        .save({ list_id: list.id, contact_id: contact.id } as Partial<NewsletterListMember>);
    }
    // Nothing is mailed here.
    jest
      .spyOn(app.get(NewsletterDispatcherService, { strict: false }), 'dispatchBatch')
      .mockResolvedValue(undefined as any);
  });
  afterEach(() =>
    source.getRepository(Newsletter).update({ status: 'scheduled' }, { status: 'draft' }),
  );
  afterAll(async () => {
    jest.restoreAllMocks();
    await source?.destroy();
  });

  it('writes the status together with the deliveries, or neither', async () => {
    const newsletter = await due();
    const planner = app.get(NewsletterPlannerService, { strict: false });
    // The same token twice, so the deliveries cannot be written.
    const token = jest.spyOn(planner as any, 'token').mockReturnValue('x'.repeat(40));
    await run();
    expect(await state(newsletter.id)).toEqual({ status: 'scheduled', deliveries: 0 });
    expect(
      app.get(NewsletterDispatcherService, { strict: false }).dispatchBatch,
    ).toHaveBeenCalled();
    // One sent at once is not left behind either.
    const controller = app.get(AdminNewsletterController, { strict: false });
    jest.spyOn(controller as any, 'mailConfigured').mockReturnValue(true);
    const form = {
      subject: 'Failed',
      from_email: 'news@example.com',
      target_list_id: list.id,
      status: 'sending',
    };
    await expect(controller.store({ user: { id: 1 } }, form)).rejects.toThrow();
    expect(await source.getRepository(Newsletter).countBy({ subject: 'Failed' })).toBe(0);
    token.mockRestore();
    // With a pool of one connection, a second one would never come.
    const connections = jest.spyOn(source, 'createQueryRunner');
    await app.get(NewsletterPlannerService, { strict: false }).plan(newsletter);
    expect(connections).toHaveBeenCalledTimes(1);
    connections.mockRestore();
    expect(await state(newsletter.id)).toEqual({ status: 'sending', deliveries: 2 });
  });

  it('leaves one that went back to draft after it was selected', async () => {
    const newsletter = await due();
    const newsletters = source.getRepository(Newsletter);
    const planner = app.get(NewsletterPlannerService, { strict: false });
    const plan = planner.plan.bind(planner);
    const spy = jest.spyOn(planner, 'plan').mockImplementation(async (...args) => {
      await newsletters.update(newsletter.id, { status: 'draft' });
      return plan(...args);
    });
    await run();
    spy.mockRestore();
    expect(await state(newsletter.id)).toEqual({ status: 'draft', deliveries: 0 });
  });

  it('sends what the admin saved, although someone else edits it meanwhile', async () => {
    const controller = app.get(AdminNewsletterController, { strict: false });
    jest.spyOn(controller as any, 'mailConfigured').mockReturnValue(true);
    const empty = await source
      .getRepository(NewsletterList)
      .save({ name: 'Nobody', kind: 'static' } as Partial<NewsletterList>);
    const form = {
      subject: 'Now',
      from_email: 'news@example.com',
      target_list_id: list.id,
      status: 'sending',
    };
    const request = { user: { id: 1 } };
    const segments = app.get(ContactSegmentResolverService, { strict: false });
    const resolve = segments.resolveSendable.bind(segments);
    const edits: Array<Promise<unknown>> = [];
    const other = { ...form, subject: 'Other', status: 'draft', target_list_id: empty.id };
    const spy = jest.spyOn(segments, 'resolveSendable').mockImplementation(async (target) => {
      const [latest] = await source
        .getRepository(Newsletter)
        .find({ where: { subject: 'Now' }, order: { id: 'DESC' } });
      edits.push(controller.update(request, latest.id, other).catch((error) => error));
      await edits[edits.length - 1];
      return resolve(target);
    });
    const draft = await due();
    // The list it had before must not count.
    await source.getRepository(Newsletter).update(draft.id, { target_list_id: empty.id });
    await controller.update(request, draft.id, form);
    await controller.store(request, form);
    spy.mockRestore();
    for (const edit of await Promise.all(edits)) {
      expect(edit).toBeInstanceOf(UnprocessableEntityException);
    }
    const sent = await source.getRepository(Newsletter).find({ where: { subject: 'Now' } });
    expect(sent).toHaveLength(2);
    for (const { id } of sent) {
      expect(await state(id)).toEqual({ status: 'sending', deliveries: 2 });
    }
  });

  it('keeps an edit and a delete apart from a transaction that is rolled back', async () => {
    const controller = app.get(AdminNewsletterController, { strict: false });
    const newsletters = source.getRepository(Newsletter);
    const request = { user: { id: 1 } };
    const [edited, deleted] = [await due(), await due()];
    await newsletters.update([edited.id, deleted.id], { status: 'draft' });
    const form = {
      subject: 'Edited',
      from_email: 'news@example.com',
      target_list_id: list.id,
      status: 'draft',
    };
    for (const act of [
      () => controller.update(request, edited.id, form),
      () => controller.destroy(request, deleted.id),
    ]) {
      const other = inTransaction(source.manager, async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        throw new Error('rolled back');
      }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await act();
      await other;
    }
    expect((await newsletters.findOneByOrFail({ id: edited.id })).subject).toBe('Edited');
    expect(await newsletters.existsBy({ id: deleted.id })).toBe(false);
  });

  describe('mailing the deliveries', () => {
    const planned = async () => {
      const newsletter = await due();
      await app.get(NewsletterPlannerService, { strict: false }).plan(newsletter);
      return newsletter.id;
    };
    /** Another process sharing the database, with a mailer that only counts. */
    const dispatcher = (sendMail: jest.Mock) =>
      new NewsletterDispatcherService(
        { enableNewsletters: true },
        source.getRepository(Newsletter),
        source.getRepository(NewsletterDelivery),
        app.get(NewsletterRendererService, { strict: false }),
        { sendMail } as any,
      );

    // Deliveries of the tests above are not wanted here.
    beforeEach(() => source.getRepository(NewsletterDelivery).clear());

    it('leaves the deliveries of a paused newsletter alone', async () => {
      const id = await planned();
      const sendMail = jest.fn();
      await source.getRepository(Newsletter).update(id, { status: 'paused' });
      await dispatcher(sendMail).dispatchBatch();
      expect(sendMail).not.toHaveBeenCalled();
      await source.getRepository(Newsletter).update(id, { status: 'sending' });
      await dispatcher(sendMail).dispatchBatch();
      expect(sendMail).toHaveBeenCalledTimes(2);
    });

    it('mails each delivery once when two runs overlap', async () => {
      await planned();
      const sendMail = jest.fn();
      await Promise.all([1, 2].map(() => dispatcher(sendMail).dispatchBatch()));
      expect(sendMail.mock.calls.map(([mail]) => mail.to).sort()).toEqual([
        'a@example.com',
        'b@example.com',
      ]);
    });

    it('stops when the newsletter is paused during the batch', async () => {
      const id = await planned();
      const sendMail = jest.fn(async () => {
        await source.getRepository(Newsletter).update(id, { status: 'paused' });
      });
      await dispatcher(sendMail).dispatchBatch();
      expect(sendMail).toHaveBeenCalledTimes(1);
      const deliveries = source.getRepository(NewsletterDelivery);
      expect(await deliveries.countBy({ newsletter_id: id, status: 'pending' })).toBe(1);
    });

    it('does not mail again what another run mailed while this one was slow', async () => {
      await planned();
      const sent: string[] = [];
      const other = dispatcher(jest.fn(async ({ to }) => void sent.push(to)));
      const slow = jest.fn(async ({ to }) => {
        sent.push(to);
        if (sent.length > 1) return;
        // So slow that its claims expire.
        await source
          .getRepository(NewsletterDelivery)
          .update({ status: 'queued', email_at_send: Not(to) }, { claimed_at: new Date(0) });
        await other.dispatchBatch();
      });
      await dispatcher(slow).dispatchBatch();
      expect(sent.sort()).toEqual(['a@example.com', 'b@example.com']);
    });

    it('does not finish a newsletter that is still being planned', async () => {
      const newsletter = await due();
      const segments = app.get(ContactSegmentResolverService, { strict: false });
      const resolve = segments.resolveSendable.bind(segments);
      const sendMail = jest.fn();
      let planning = () => {};
      const started = new Promise<void>((done) => (planning = done));
      const spy = jest.spyOn(segments, 'resolveSendable').mockImplementation(async (...args) => {
        planning();
        await new Promise((done) => setTimeout(done, 50));
        return resolve(...args);
      });
      const plan = app.get(NewsletterPlannerService, { strict: false }).plan(newsletter);
      await started;
      await Promise.all([plan, dispatcher(sendMail).dispatchBatch()]);
      spy.mockRestore();
      await dispatcher(sendMail).dispatchBatch();
      expect(sendMail).toHaveBeenCalledTimes(2);
      expect((await state(newsletter.id)).status).toBe('sent');
    });

    it('does not mail again what it could not count', async () => {
      const id = await planned();
      const sendMail = jest.fn();
      await source.query(
        `CREATE TRIGGER no_count BEFORE UPDATE OF summary_sent
         ON ${source.getMetadata(Newsletter).tableName}
         BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
      );
      const deliveries = source.getRepository(NewsletterDelivery);
      try {
        for (let run = 0; run < 3; run++) {
          await dispatcher(sendMail)
            .dispatchBatch()
            .catch(() => undefined);
          await deliveries.update({ status: 'queued' }, { claimed_at: new Date(0) });
        }
      } finally {
        await source.query('DROP TRIGGER no_count');
      }
      expect(sendMail).toHaveBeenCalledTimes(2);
      expect(await deliveries.countBy({ newsletter_id: id, status: 'sent' })).toBe(2);
    });

    it('records what was mailed apart from a transaction that is rolled back', async () => {
      const id = await planned();
      let other: Promise<unknown> | undefined;
      const sendMail = jest.fn(async () => {
        other ??= inTransaction(source.manager, async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          throw new Error('rolled back');
        }).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await dispatcher(sendMail).dispatchBatch();
      await other;
      const deliveries = source.getRepository(NewsletterDelivery);
      expect(await deliveries.countBy({ newsletter_id: id, status: 'sent' })).toBe(2);
      expect(await source.getRepository(Newsletter).findOneByOrFail({ id })).toMatchObject({
        status: 'sent',
        summary_sent: 2,
      });
    });
  });
});
