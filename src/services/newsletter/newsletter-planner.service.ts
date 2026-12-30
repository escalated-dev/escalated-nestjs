import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, FindOptionsWhere, In, Repository } from 'typeorm';
import { inTransaction } from '../transaction';
import { randomBytes } from 'crypto';
import { Contact } from '../../entities/contact.entity';
import { Newsletter, NewsletterDelivery } from '../../entities/newsletter';
import { ContactSegmentResolverService } from './contact-segment-resolver.service';
import { BounceSuppressionStoreService } from './bounce-suppression-store.service';

@Injectable()
export class NewsletterPlannerService {
  constructor(
    private readonly segments: ContactSegmentResolverService,
    private readonly bounces: BounceSuppressionStoreService,
    @InjectRepository(Newsletter)
    private readonly newsletters: Repository<Newsletter>,
    @InjectRepository(NewsletterDelivery)
    private readonly deliveries: Repository<NewsletterDelivery>,
    @InjectRepository(Contact)
    private readonly contacts: Repository<Contact>,
  ) {}

  /**
   * Starts sending: the status `sending` and the deliveries are written
   * together, so nobody sees one without the other. With `only`, just if the
   * newsletter still matches it; false if it does not. `changes` are saved with
   * the status, so the recipients belong to exactly what is sent. Everything runs on the one
   * connection of the transaction, which `outer` may already be in.
   */
  async plan(
    newsletter: Newsletter,
    only: FindOptionsWhere<Newsletter> = {},
    changes: Partial<Newsletter> = {},
    outer: EntityManager = this.newsletters.manager,
  ): Promise<boolean> {
    return inTransaction(outer, async (manager) => {
      const newsletters = manager.withRepository(this.newsletters);
      // First, so nobody changes the newsletter while its recipients are read.
      const { affected } = await newsletters.update(
        { ...only, id: newsletter.id },
        { ...changes, status: 'sending' },
      );
      if (affected === 0) return false;
      const rows = await this.deliveriesFor(newsletter, manager);
      await newsletters.update(newsletter.id, { summary_total: rows.length });
      for (let i = 0; i < rows.length; i += 500) {
        await manager.withRepository(this.deliveries).insert(rows.slice(i, i + 500));
      }
      return true;
    });
  }

  private async deliveriesFor(
    newsletter: Newsletter,
    manager: EntityManager,
  ): Promise<Partial<NewsletterDelivery>[]> {
    const list = await manager
      .withRepository(this.newsletters)
      .createQueryBuilder('n')
      .leftJoinAndSelect('n.targetList', 'list')
      .where('n.id = :id', { id: newsletter.id })
      .getOne();
    if (!list?.targetList) return [];

    const contactIds = await this.segments.resolveSendable(list.targetList, manager);
    if (contactIds.length === 0) return [];

    const contacts = await manager.withRepository(this.contacts).find({
      where: { id: In(contactIds) },
      select: { id: true, email: true },
    });
    const emails = contacts.map((c) => c.email);
    const sendable = new Set(
      (await this.bounces.filterSendable(emails, manager)).map((e) => e.toLowerCase()),
    );

    const rows: Partial<NewsletterDelivery>[] = [];
    for (const contact of contacts) {
      if (!sendable.has(contact.email.toLowerCase())) continue;
      rows.push({
        newsletter_id: newsletter.id,
        contact_id: contact.id,
        email_at_send: contact.email,
        status: 'pending',
        tracking_token: this.token(),
        attempt_count: 0,
        is_test: false,
      });
    }

    return rows;
  }

  private token(): string {
    return randomBytes(20).toString('hex'); // 40 hex chars
  }
}
