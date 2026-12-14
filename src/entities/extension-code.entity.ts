import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { userIdColumn, UserId } from '../config/user-id-column';

@Entity('escalated_extension_codes')
export class ExtensionCode {
  @PrimaryColumn({ type: 'varchar', length: 64 }) digest: string;
  @Column(userIdColumn()) userId: UserId;
  @Column({ length: 43 }) challenge: string;
  @Column({ length: 255 }) redirectUri: string;
  @Column({ length: 32 }) extensionId: string;
  @Column({ length: 64 }) clientName: string;
  @Index() @Column({ type: 'bigint' }) expiresAt: string;
  @Column({ default: false }) used: boolean;
  @Column({ type: 'integer', nullable: true }) issuedTokenId: number | null;
}
