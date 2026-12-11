import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { userIdColumn, UserId } from '../config/user-id-column';

/**
 * One AI assist request, for the admin usage table (docs/ai-assist.md).
 * `prompt` and `response` are filled only while `ai_log_content` is on, and
 * are stored sealed. No foreign keys: a row outlives the ticket, the
 * connection and the user it names.
 */
@Entity('escalated_ai_requests')
export class AiRequest {
  @PrimaryGeneratedColumn()
  id: number;

  @Column(userIdColumn({ nullable: true }))
  userId: UserId | null;

  @Column({ type: 'int', nullable: true })
  ticketId: number | null;

  @Column({ type: 'int', nullable: true })
  aiConnectionId: number | null;

  /** `suggest_reply`, `summarize` or `rewrite`. */
  @Column({ type: 'varchar', length: 32 })
  feature: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  model: string | null;

  @Column({ type: 'int', nullable: true })
  inputTokens: number | null;

  @Column({ type: 'int', nullable: true })
  outputTokens: number | null;

  @Column({ type: 'int', nullable: true })
  durationMs: number | null;

  /** `success` or `error`. */
  @Column({ type: 'varchar', length: 16 })
  status: string;

  @Column({ type: 'varchar', length: 500, nullable: true })
  error: string | null;

  @Column({ type: 'text', nullable: true })
  prompt: string | null;

  @Column({ type: 'text', nullable: true })
  response: string | null;

  @Index()
  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  toJSON() {
    const { prompt: _prompt, response: _response, ...rest } = this;
    return rest;
  }
}
