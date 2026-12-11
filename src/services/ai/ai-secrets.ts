import { Inject, Injectable, Optional } from '@nestjs/common';
import { SecretBox } from '../../access/secret-box';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';

/**
 * Seals AI provider API keys, and the prompts and answers the usage log keeps
 * while `ai_log_content` is on, with AES-256-GCM (`SecretBox`). The key is
 * `ai.secret`, else `ESCALATED_AI_SECRET`, else the keys two-factor falls
 * back to. Without one nothing secret can be stored: connections without a
 * key still work, and the usage log keeps metadata only.
 */
@Injectable()
export class AiSecrets {
  private box: SecretBox | null | undefined;

  constructor(
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  private secretBox(): SecretBox | null {
    if (this.box === undefined) {
      const key =
        this.options.ai?.secret ||
        process.env.ESCALATED_AI_SECRET ||
        this.options.twoFactor?.secret ||
        process.env.ESCALATED_TWO_FACTOR_SECRET ||
        this.options.guestAccess?.secret ||
        process.env.ESCALATED_GUEST_ACCESS_SECRET ||
        this.options.inbound?.replySecret;
      this.box = key ? new SecretBox(key) : null;
    }
    return this.box;
  }

  /** Whether a sealing key is configured. */
  available(): boolean {
    return this.secretBox() !== null;
  }

  /** The sealed value; throws without a sealing key. */
  seal(plain: string): string {
    const box = this.secretBox();
    if (!box) throw new Error('AI assist has no key to seal secrets: set ai.secret.');
    return box.seal(plain);
  }

  /** The plain value, or null when it cannot be opened (no key, another key, tampered). */
  open(sealed: string | null | undefined): string | null {
    if (!sealed) return null;
    try {
      return this.secretBox()?.open(sealed) ?? null;
    } catch {
      return null;
    }
  }
}
