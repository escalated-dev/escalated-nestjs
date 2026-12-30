import { EscalatedSchedulerService } from '../../../src/scheduling/escalated-scheduler.service';

describe('sending due newsletters', () => {
  it('plans only those it moved from scheduled to sending', async () => {
    const newsletters = {
      find: jest.fn(async () => [
        { id: 1, status: 'scheduled' },
        { id: 2, status: 'scheduled' },
      ]),
      // The first went back to draft after it was selected.
      update: jest.fn(async ({ id }: any, _changes: unknown) => ({ affected: id === 1 ? 0 : 1 })),
    };
    const planner = { plan: jest.fn(async () => undefined) };
    const dispatcher = { dispatchBatch: jest.fn(async () => undefined) };
    const none = {} as any;
    const scheduler = new EscalatedSchedulerService(
      { enableNewsletters: true },
      none,
      none,
      none,
      none,
      none,
      none,
      planner as any,
      dispatcher as any,
      newsletters as any,
    );

    await scheduler.runNewsletters();

    expect(newsletters.update).toHaveBeenCalledWith(
      { id: 1, status: 'scheduled', scheduled_at: expect.anything() },
      { status: 'sending' },
    );
    expect(planner.plan).toHaveBeenCalledTimes(1);
    expect(planner.plan).toHaveBeenCalledWith({ id: 2, status: 'sending' });
    expect(dispatcher.dispatchBatch).toHaveBeenCalledTimes(1);
  });
});
