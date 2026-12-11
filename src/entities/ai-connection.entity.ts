import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * An AI assist provider connection (docs/ai-assist.md): a provider account
 * and a model. `apiKey` holds the key sealed with the AI secret (see
 * `AiSecrets`), and is never serialized: the admin page learns only whether
 * one is set.
 */
@Entity('escalated_ai_connections')
export class AiConnection {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 100 })
  name: string;

  /** `openai_compatible` or `anthropic`. */
  @Column({ type: 'varchar', length: 32 })
  driver: string;

  @Column({ type: 'varchar', length: 500 })
  baseUrl: string;

  /** The sealed key, or null for servers that need none. */
  @Column({ type: 'text', nullable: true })
  apiKey: string | null;

  @Column({ type: 'varchar', length: 200 })
  model: string;

  @Column({ default: true })
  isActive: boolean;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  toJSON() {
    const { apiKey: _apiKey, ...rest } = this;
    return rest;
  }
}
