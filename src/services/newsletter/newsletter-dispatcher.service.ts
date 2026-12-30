import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, IsNull, LessThan, LessThanOrEqual, Or, Raw, Repository } from 'typeorm';
import { MailerService } from '@nestjs-modules/mailer';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import { Newsletter, NewsletterDelivery } from '../../entities/newsletter';
import { inTransaction } from '../transaction';
import { NewsletterRendererService } from './newsletter-renderer.service';

@Injectable()
export class NewsletterDispatcherService {
  private readonly logger = new Logger(NewsletterDispatcherService.name);
  private readonly sentByMinute = new Map<string, { count: number; expiresAt: number }>();
  private static readonly BACKOFF_MINUTES = [1, 5, 30];

  constructor(
    @Inject(ESCALATED_OPTIONS)
    private readonly options: EscalatedModuleOptions,
    @InjectRepository(Newsletter)
    private readonly newsletters: Repository<Newsletter>,
    @InjectRepository(NewsletterDelivery)
    private readonly deliveries: Repository<NewsletterDelivery>,
    private readonly renderer: NewsletterRendererService,
    @Optional() private readonly mailer?: MailerService,
  ) {}

  async dispatchBatch(): Promise<void> {
    if (!this.options.enableNewsletters) return;

    await this.reclaimStuckRows();

    const batchSize = this.options.newsletters?.batchSize ?? 50;
    const rateLimit = this.options.newsletters?.rateLimitPerMinute ?? 60;
    const allowance = Math.max(0, rateLimit - this.sentThisMinute());

    if (allowance === 0) {
      await this.finalizeCompletedNewsletters();
      await this.checkAutoPauseAcrossActiveNewsletters();
      return;
    }

    const pending = await this.deliveries.find({
      where: this.mailable(),
      order: { id: 'ASC' as const },
      take: Math.min(batchSize, allowance),
    });

    if (pending.length === 0) {
      await this.finalizeCompletedNewsletters();
      await this.checkAutoPauseAcrossActiveNewsletters();
      return;
    }

    for (const delivery of pending) {
      // Claimed right before it is mailed: meanwhile the newsletter may have been
      // paused, or another run may have taken the delivery.
      const { affected } = await inTransaction(this.newsletters.manager, (manager) =>
        manager
          .withRepository(this.deliveries)
          .update(
            { ...this.mailable(), id: delivery.id },
            { status: 'queued', claimed_at: new Date() },
          ),
      );
      if (affected === 0) continue;
      this.incrementSentThisMinute(1);
      await this.dispatchOne(delivery);
    }

    await this.finalizeCompletedNewsletters();
    await this.checkAutoPauseAcrossActiveNewsletters();
  }

  /** Pending, due, and of a newsletter that is being sent. */
  private mailable(): FindOptionsWhere<NewsletterDelivery> {
    const sending = this.newsletters
      .createQueryBuilder('sending')
      .select('sending.id')
      .where('sending.status = :sending')
      .getQuery();
    return {
      status: 'pending',
      next_attempt_at: Or(IsNull(), LessThanOrEqual(new Date())),
      newsletter_id: Raw((column) => `${column} IN (${sending})`, { sending: 'sending' }),
    };
  }

  private async dispatchOne(delivery: NewsletterDelivery): Promise<void> {
    const full = await this.deliveries.findOne({
      where: { id: delivery.id },
      relations: { newsletter: { template: true }, contact: true },
    });
    if (!full) return;

    try {
      if (!this.mailer) {
        throw new Error('Mailer not configured — set options.mail to enable sending');
      }
      const html = this.renderer.render(full);
      const unsub = this.renderer.unsubscribeUrl(full);
      const host = new URL(this.options.appUrl ?? 'http://localhost').host;
      await this.mailer.sendMail({
        to: full.email_at_send,
        from: this.formatFrom(full),
        replyTo: full.newsletter.reply_to ?? undefined,
        subject: full.newsletter.subject,
        html,
        headers: {
          'List-Unsubscribe': `<${unsub}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          'X-Escalated-Newsletter-Id': String(full.newsletter_id),
          'Message-ID': `<n-${full.newsletter_id}-${full.tracking_token}@${host}>`,
        },
      });
    } catch (error) {
      this.logger.warn(
        `Newsletter delivery ${full.id} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      const attempts = full.attempt_count + 1;
      if (attempts >= 3) {
        await this.record(full, {
          status: 'failed',
          failure_reason: error instanceof Error ? error.message : String(error),
          attempt_count: attempts,
          claimed_at: null,
          next_attempt_at: null,
        });
      } else {
        await this.record(full, {
          status: 'pending',
          attempt_count: attempts,
          claimed_at: null,
          next_attempt_at: this.backoffDate(attempts),
        });
      }
      return;
    }
    // Outside the try: a mail that went out is not tried again if this fails.
    await this.record(full, {
      status: 'sent',
      sent_at: new Date(),
      claimed_at: null,
      next_attempt_at: null,
    });
  }

  /** The outcome of a delivery first: a count that fails must not have it mailed again. */
  private async record(
    delivery: NewsletterDelivery,
    outcome: Partial<NewsletterDelivery>,
  ): Promise<void> {
    await inTransaction(this.newsletters.manager, (manager) =>
      manager.withRepository(this.deliveries).update(delivery.id, outcome),
    );
    if (outcome.status !== 'sent') return;
    try {
      await inTransaction(this.newsletters.manager, (manager) =>
        manager
          .withRepository(this.newsletters)
          .increment({ id: delivery.newsletter_id }, 'summary_sent', 1),
      );
    } catch (error) {
      this.logger.warn(
        `Newsletter delivery ${delivery.id} was sent but not counted: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private formatFrom(d: NewsletterDelivery): string {
    return d.newsletter.from_name
      ? `"${d.newsletter.from_name}" <${d.newsletter.from_email}>`
      : d.newsletter.from_email;
  }

  private async reclaimStuckRows(): Promise<void> {
    const minutes = this.options.newsletters?.claimTimeoutMinutes ?? 10;
    const cutoff = new Date(Date.now() - minutes * 60_000);
    await this.deliveries.update(
      { status: 'queued', claimed_at: LessThan(cutoff) },
      { status: 'pending', claimed_at: null },
    );
  }

  private async finalizeCompletedNewsletters(): Promise<void> {
    const sending = await this.newsletters.find({ where: { status: 'sending' } });
    const open = this.deliveries
      .createQueryBuilder('open')
      .select('open.newsletter_id')
      .where("open.status IN ('pending', 'queued')")
      .getQuery();
    for (const n of sending) {
      // In turn with the planner, which writes the status before the deliveries.
      await inTransaction(this.newsletters.manager, (manager) =>
        manager.withRepository(this.newsletters).update(
          {
            id: Raw((column) => `${column} = :newsletter AND ${column} NOT IN (${open})`, {
              newsletter: n.id,
            }),
            status: 'sending',
          },
          { status: 'sent', sent_at: n.sent_at ?? new Date() },
        ),
      );
    }
  }

  private async checkAutoPauseAcrossActiveNewsletters(): Promise<void> {
    const threshold = this.options.newsletters?.autoPauseThreshold ?? 100;
    const rate = this.options.newsletters?.autoPauseBounceRate ?? 0.05;
    const sending = await this.newsletters.find({ where: { status: 'sending' } });
    for (const n of sending) {
      const firstTerminal = await this.deliveries.find({
        where: [
          { newsletter_id: n.id, status: 'sent' },
          { newsletter_id: n.id, status: 'bounced' },
          { newsletter_id: n.id, status: 'complained' },
          { newsletter_id: n.id, status: 'failed' },
        ],
        select: { id: true, status: true },
        order: { id: 'ASC' },
        take: threshold,
      });
      if (firstTerminal.length < threshold) continue;
      const bounced = firstTerminal.filter((delivery) => delivery.status === 'bounced').length;
      if (bounced / threshold >= rate) {
        await this.newsletters.update(n.id, { status: 'paused' });
        this.logger.warn(`Newsletter ${n.id} auto-paused: ${bounced}/${threshold} bounced`);
      }
    }
  }

  private backoffDate(attempts: number): Date {
    const minutes = NewsletterDispatcherService.BACKOFF_MINUTES[attempts - 1] ?? 30;
    return new Date(Date.now() + minutes * 60_000);
  }

  private minuteKey(): string {
    const now = new Date();
    return `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(
      now.getUTCDate(),
    ).padStart(2, '0')}${String(now.getUTCHours()).padStart(2, '0')}${String(
      now.getUTCMinutes(),
    ).padStart(2, '0')}`;
  }

  private sentThisMinute(): number {
    const key = this.minuteKey();
    const entry = this.sentByMinute.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.sentByMinute.delete(key);
      return 0;
    }
    return entry.count;
  }

  private incrementSentThisMinute(count: number): void {
    const key = this.minuteKey();
    const entry = this.sentByMinute.get(key);
    this.sentByMinute.set(key, {
      count: (entry?.count ?? 0) + count,
      expiresAt: Date.now() + 120_000,
    });
  }
}
