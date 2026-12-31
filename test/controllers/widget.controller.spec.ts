import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { BadRequestException } from '@nestjs/common';
import { WidgetController } from '../../src/controllers/widget/widget.controller';
import { TicketService } from '../../src/services/ticket.service';
import { ReplyService } from '../../src/services/reply.service';
import { KnowledgeBaseService } from '../../src/services/knowledge-base.service';
import { SatisfactionRatingService } from '../../src/services/satisfaction-rating.service';
import { ContactService } from '../../src/services/contact.service';
import { SettingsService } from '../../src/services/settings.service';
import { DepartmentService } from '../../src/services/department.service';
import { ESCALATED_OPTIONS, ESCALATED_THROTTLER_STORAGE } from '../../src/config/escalated.config';
import type { EscalatedModuleOptions } from '../../src/config/escalated.config';
import { ESCALATED_EVENTS } from '../../src/events/escalated.events';
import { GuestTicketsService } from '../../src/services/guest-tickets.service';
import { GuestAccessService } from '../../src/services/guest-access.service';

import { Ticket } from '../../src/entities/ticket.entity';

interface MockedModule {
  controller: WidgetController;
  ticketService: { create: jest.Mock; findById: jest.Mock };
  contactService: { findOrCreateByEmail: jest.Mock };
  settingsService: { getTyped: jest.Mock };
  eventEmitter: { emit: jest.Mock };
}

async function buildModule(
  policy?: EscalatedModuleOptions['guestPolicy'],
  storedPolicy?: EscalatedModuleOptions['guestPolicy'] | null,
): Promise<MockedModule> {
  const mockTicket = {
    id: 1,
    referenceNumber: 'TK-ABC',
    subject: 'Widget Ticket',
    guestAccessToken: 'abc-123',
  };

  const ticketService = {
    create: jest.fn().mockResolvedValue(mockTicket),
    findById: jest.fn().mockResolvedValue(mockTicket),
  };

  const contactService = {
    findOrCreateByEmail: jest.fn().mockResolvedValue({ id: 42, email: 'alice@x.com' }),
  };

  const settingsService = {
    getTyped: jest
      .fn()
      .mockImplementation(async (_key: string, defaultValue: unknown) =>
        storedPolicy !== undefined ? storedPolicy : defaultValue,
      ),
  };

  const eventEmitter = { emit: jest.fn() };

  const options: EscalatedModuleOptions = policy ? { guestPolicy: policy } : {};

  const module: TestingModule = await Test.createTestingModule({
    controllers: [WidgetController],
    providers: [
      { provide: getRepositoryToken(Ticket), useValue: { findOne: jest.fn() } },
      { provide: GuestAccessService, useValue: { ticketForToken: jest.fn() } },
      { provide: TicketService, useValue: ticketService },
      { provide: ContactService, useValue: contactService },
      { provide: SettingsService, useValue: settingsService },
      { provide: DepartmentService, useValue: { findAll: jest.fn().mockResolvedValue([]) } },
      {
        provide: ReplyService,
        useValue: {
          findByTicketId: jest.fn().mockResolvedValue([]),
          create: jest.fn().mockResolvedValue({ id: 1, body: 'Reply' }),
        },
      },
      {
        provide: KnowledgeBaseService,
        useValue: {
          searchArticles: jest.fn().mockResolvedValue([]),
          findArticleBySlug: jest.fn().mockResolvedValue({ id: 1, title: 'Article' }),
        },
      },
      {
        provide: SatisfactionRatingService,
        useValue: {
          findByToken: jest.fn().mockResolvedValue({ id: 1, rating: 5 }),
          submitByToken: jest.fn().mockResolvedValue({ id: 1, rating: 4 }),
        },
      },
      { provide: ESCALATED_OPTIONS, useValue: options },
      { provide: EventEmitter2, useValue: eventEmitter },
      { provide: ESCALATED_THROTTLER_STORAGE, useClass: ThrottlerStorageService },
      {
        // Proof of the email is covered by test/integration/verified-guest-access.spec.ts.
        provide: GuestTicketsService,
        useValue: {
          withProof: jest.fn((_body: unknown, _purpose: string, run: () => unknown) => run()),
          grantFor: jest.fn().mockResolvedValue({
            guest_access_token: 'grant',
            expires_at: '2030-01-01T00:00:00.000Z',
          }),
        },
      },
    ],
  }).compile();

  return {
    controller: module.get(WidgetController),
    ticketService,
    contactService,
    settingsService,
    eventEmitter,
  };
}

describe('WidgetController', () => {
  it('should be defined', async () => {
    const { controller } = await buildModule();
    expect(controller).toBeDefined();
  });

  describe('createTicket (public email path)', () => {
    it('resolves a Contact by email and passes contactId to TicketService', async () => {
      const { controller, ticketService, contactService } = await buildModule();

      const result = await controller.createTicket({
        email: 'alice@x.com',
        name: 'Alice',
        subject: 'Help',
        description: 'd',
      });

      expect(contactService.findOrCreateByEmail).toHaveBeenCalledWith('alice@x.com', 'Alice');
      expect(ticketService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'widget',
          subject: 'Help',
          description: 'd',
          contactId: 42,
        }),
        0,
      );
      expect(result).toMatchObject({ reference: 'TK-ABC', guest_access_token: 'grant' });
    });

    it('passes name as null when the submitter omits it', async () => {
      const { controller, contactService } = await buildModule();

      await controller.createTicket({
        email: 'alice@x.com',
        subject: 'Help',
        description: 'd',
      });

      expect(contactService.findOrCreateByEmail).toHaveBeenCalledWith('alice@x.com', undefined);
    });
  });

  describe('createTicket (authenticated host-user path)', () => {
    it('files the ticket as req.user without resolving a Contact', async () => {
      const { controller, ticketService, contactService } = await buildModule();

      await controller.createTicket({ subject: 'Help', description: 'd' }, { user: { id: 17 } });

      expect(contactService.findOrCreateByEmail).not.toHaveBeenCalled();
      expect(ticketService.create).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'widget' }),
        17,
      );
    });

    it('ignores a requesterId in the body in favour of req.user', async () => {
      const { controller, ticketService } = await buildModule();

      await controller.createTicket(
        { requesterId: 42, subject: 'Help', description: 'd' },
        { user: { id: 17 } },
      );

      expect(ticketService.create).toHaveBeenCalledWith(expect.anything(), 17);
    });

    it('rejects an anonymous requesterId instead of filing the ticket as that user', async () => {
      const { controller, ticketService } = await buildModule();

      await expect(
        controller.createTicket({ requesterId: 42, subject: 'Help', description: 'd' }, {}),
      ).rejects.toThrow(BadRequestException);
      expect(ticketService.create).not.toHaveBeenCalled();
    });

    it('rejects when neither email nor requesterId is supplied', async () => {
      const { controller } = await buildModule();

      await expect(controller.createTicket({ subject: 'Help', description: 'd' })).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('createTicket (guest policy)', () => {
    it('mode=unassigned leaves requesterId=0', async () => {
      const { controller, ticketService } = await buildModule({ mode: 'unassigned' });

      await controller.createTicket({
        email: 'a@b.com',
        subject: 's',
        description: 'd',
      });

      expect(ticketService.create).toHaveBeenCalledWith(expect.anything(), 0);
    });

    it('mode=guest_user uses the configured guestUserId as requesterId', async () => {
      const { controller, ticketService } = await buildModule({
        mode: 'guest_user',
        guestUserId: 99,
      });

      await controller.createTicket({
        email: 'a@b.com',
        subject: 's',
        description: 'd',
      });

      expect(ticketService.create).toHaveBeenCalledWith(expect.anything(), 99);
    });

    it('mode=prompt_signup leaves requesterId=0 and emits a signup invite event', async () => {
      const { controller, ticketService, eventEmitter } = await buildModule({
        mode: 'prompt_signup',
      });

      await controller.createTicket({
        email: 'a@b.com',
        name: 'Alice',
        subject: 's',
        description: 'd',
      });

      expect(ticketService.create).toHaveBeenCalledWith(expect.anything(), 0);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        ESCALATED_EVENTS.SIGNUP_INVITE,
        expect.objectContaining({ contactId: 42 }),
      );
    });

    it('defaults to unassigned when no policy is configured', async () => {
      const { controller, ticketService } = await buildModule();

      await controller.createTicket({
        email: 'a@b.com',
        subject: 's',
        description: 'd',
      });

      expect(ticketService.create).toHaveBeenCalledWith(expect.anything(), 0);
    });

    it('reads policy from SettingsService when set (overrides module option)', async () => {
      const { controller, ticketService, settingsService } = await buildModule(
        { mode: 'unassigned' }, // module option says unassigned
        { mode: 'guest_user', guestUserId: 77 }, // settings says guest_user
      );

      await controller.createTicket({
        email: 'a@b.com',
        subject: 's',
        description: 'd',
      });

      expect(settingsService.getTyped).toHaveBeenCalledWith('guest_policy', null);
      expect(ticketService.create).toHaveBeenCalledWith(expect.anything(), 77);
    });

    it('falls back to module option when settings returns null', async () => {
      const { controller, ticketService } = await buildModule(
        { mode: 'guest_user', guestUserId: 33 },
        null,
      );

      await controller.createTicket({
        email: 'a@b.com',
        subject: 's',
        description: 'd',
      });

      expect(ticketService.create).toHaveBeenCalledWith(expect.anything(), 33);
    });
  });

  describe('searchKb', () => {
    it('should search knowledge base', async () => {
      const { controller } = await buildModule();
      const result = await controller.searchKb('help');
      expect(result).toEqual([]);
    });

    it('should return empty for no query', async () => {
      const { controller } = await buildModule();
      const result = await controller.searchKb('');
      expect(result).toEqual([]);
    });
  });

  describe('submitRating', () => {
    it('should submit CSAT rating', async () => {
      const { controller } = await buildModule();
      const result = await controller.submitRating('token-123', { rating: 4, comment: 'Good' });
      expect(result.rating).toBe(4);
    });
  });
});
