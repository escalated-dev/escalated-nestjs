import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { NewsletterEnabledGuard } from '../../src/guards/newsletter-enabled.guard';
import { AdminNewsletterController } from '../../src/controllers/newsletter/admin-newsletter.controller';
import {
  NewsletterEspWebhookController,
  NewsletterPublicController,
} from '../../src/controllers/newsletter/newsletter-public.controller';

function responseMock() {
  const res: any = {
    status: jest.fn().mockReturnThis(),
    type: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    redirect: jest.fn().mockReturnThis(),
  };
  return res;
}

describe('Newsletter HTTP smoke tests', () => {
  it('enabled guard returns 404 when newsletters are disabled', () => {
    const guard = new NewsletterEnabledGuard({ enableNewsletters: false });
    expect(() => guard.canActivate({} as any)).toThrow(NotFoundException);
  });

  it('admin index returns the Laravel page component name', async () => {
    const controller = new AdminNewsletterController(
      { enableNewsletters: true, newsletters: {} },
      { require: jest.fn() } as any,
      {} as any,
      {} as any,
      { find: jest.fn(async () => [{ id: 1 }]) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(controller.index({ user: { id: 1 } }, 'drafts')).resolves.toEqual({
      component: 'Escalated/Admin/Newsletters/Index',
      props: { newsletters: [{ id: 1 }], tab: 'drafts' },
    });
  });

  it('public open pixel records the stripped token and returns bytes', async () => {
    const tracker = { recordOpen: jest.fn(), recordClick: jest.fn() };
    const controller = new NewsletterPublicController(
      tracker as any,
      { render: jest.fn() } as any,
      {} as any,
      {} as any,
    );
    const res = responseMock();
    await controller.open('abc.gif', res);
    expect(tracker.recordOpen).toHaveBeenCalledWith('abc');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(Buffer.isBuffer(res.send.mock.calls[0][0])).toBe(true);
  });

  it('public click rejects non-http destinations', async () => {
    const controller = new NewsletterPublicController(
      { recordOpen: jest.fn(), recordClick: jest.fn() } as any,
      { render: jest.fn() } as any,
      {} as any,
      {} as any,
    );
    const encoded = Buffer.from('javascript:alert(1)', 'utf8').toString('base64');
    await expect(controller.click('abc', encoded, responseMock())).rejects.toThrow(
      BadRequestException,
    );
  });

  it('public click redirects only to links of the newsletter', async () => {
    const tracker = { recordClick: jest.fn() };
    const isTrackedLink = jest.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const controller = new NewsletterPublicController(
      tracker as any,
      { isTrackedLink } as any,
      { findOne: jest.fn(async () => ({ id: '1' })) } as any,
      {} as any,
    );
    const encoded = Buffer.from('https://a.example/', 'utf8').toString('base64');
    const refused = responseMock();
    await controller.click('abc', encoded, refused, 'bad');
    expect(refused.status).toHaveBeenCalledWith(400);
    expect(refused.redirect).not.toHaveBeenCalled();
    expect(tracker.recordClick).not.toHaveBeenCalled();

    const accepted = responseMock();
    await controller.click('abc', encoded, accepted, 'good');
    expect(accepted.redirect).toHaveBeenCalledWith(302, 'https://a.example/');
  });

  describe('changing a newsletter', () => {
    const form = {
      subject: 'After',
      from_email: 'f@example.com',
      target_list_id: 1,
      status: 'draft',
    };
    const update = (status: string, affected = 1, denied: string[] = []) => {
      const newsletters = {
        findOne: jest.fn(async () => ({ id: 3, status })),
        update: jest.fn(async () => ({ affected })),
        manager: { transaction: (work: any) => work({ withRepository: (repo: any) => repo }) },
      };
      const require = jest.fn(async (_req: unknown, slug: string) => {
        if (denied.includes(slug)) throw new ForbiddenException();
      });
      const controller = new AdminNewsletterController(
        { enableNewsletters: true, newsletters: {} },
        { require } as any,
        {} as any,
        {} as any,
        newsletters as any,
        { count: jest.fn(async () => 1) } as any,
        {} as any,
        {} as any,
      );
      return { newsletters, done: controller.update({}, 3, form) };
    };

    it.each(['sending', 'paused', 'sent', 'failed'])('refuses one that is %s', async (status) => {
      const { newsletters, done } = update(status);
      await expect(done).rejects.toThrow(UnprocessableEntityException);
      expect(newsletters.update).not.toHaveBeenCalled();
    });

    it('needs the send permission for a scheduled one', async () => {
      const { newsletters, done } = update('scheduled', 1, ['newsletters.send']);
      await expect(done).rejects.toThrow(ForbiddenException);
      expect(newsletters.update).not.toHaveBeenCalled();
      await expect(update('draft', 1, ['newsletters.send']).done).resolves.toBeDefined();
    });

    it('refuses one whose status changed since it was read', async () => {
      const { newsletters, done } = update('draft', 0);
      await expect(done).rejects.toThrow(UnprocessableEntityException);
      expect(newsletters.update).toHaveBeenCalledWith(
        { id: 3, status: 'draft' },
        expect.objectContaining({ subject: 'After' }),
      );
    });
  });

  it('does not delete a draft that started sending meanwhile', async () => {
    const newsletters = {
      findOne: jest.fn(async () => ({ id: 3, status: 'draft' })),
      delete: jest.fn(async (criteria: any) => ({
        affected: criteria?.status === 'draft' ? 0 : 1,
      })),
      manager: { transaction: (work: any) => work({ withRepository: (repo: any) => repo }) },
    };
    const controller = new AdminNewsletterController(
      { enableNewsletters: true, newsletters: {} },
      { require: jest.fn() } as any,
      {} as any,
      {} as any,
      newsletters as any,
      {} as any,
      {} as any,
      {} as any,
    );
    await expect(controller.destroy({}, 3)).rejects.toThrow(UnprocessableEntityException);
    expect(newsletters.delete).toHaveBeenCalledWith({ id: 3, status: 'draft' });
  });

  it('webhook handlers extract token and map sendgrid spam reports', async () => {
    const tracker = {
      recordOpen: jest.fn(),
      recordClick: jest.fn(),
      recordBounce: jest.fn(),
      recordComplaint: jest.fn(),
    };
    const controller = new NewsletterEspWebhookController(tracker as any);
    await expect(
      controller.sendgrid([{ event: 'spamreport', 'smtp-id': '<n-12-abc123@example.com>' }]),
    ).resolves.toEqual({ ok: true });
    expect(tracker.recordComplaint).toHaveBeenCalledWith('abc123');
  });
});
