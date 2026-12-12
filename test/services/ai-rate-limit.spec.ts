import type { ThrottlerStorage } from '@nestjs/throttler';
import { AiAssistService } from '../../src/services/ai/ai-assist.service';

/**
 * A storage that blocks the way @nestjs/throttler's own storage did before
 * 6.8 (and the way storages written against that contract still do): once
 * over the limit, the key is blocked for `blockDuration`; a block that has
 * already run out is reset on the same call.
 */
class BlockingStorage {
  private hits = new Map<string, number>();
  private blockedUntil = new Map<string, number>();

  async increment(key: string, _ttl: number, limit: number, blockDuration: number) {
    const now = Date.now();
    const until = this.blockedUntil.get(key);
    if (until !== undefined && until > now) {
      return {
        totalHits: limit + 1,
        timeToExpire: 60,
        isBlocked: true,
        timeToBlockExpire: Math.ceil((until - now) / 1000),
      };
    }
    const total = (this.hits.get(key) ?? 0) + 1;
    this.hits.set(key, total);
    if (total > limit && blockDuration > 0) {
      this.blockedUntil.set(key, now + blockDuration);
      return {
        totalHits: total,
        timeToExpire: 60,
        isBlocked: true,
        timeToBlockExpire: Math.ceil(blockDuration / 1000),
      };
    }
    if (total > limit) this.hits.set(key, 1);
    return { totalHits: total, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 };
  }
}

describe('AI assist rate limit', () => {
  const service = (storage: ThrottlerStorage) =>
    new AiAssistService(
      { get: async () => 2 } as any,
      null as any,
      null as any,
      null as any,
      null as any,
      null as any,
      storage,
      {},
    );

  it('blocks an agent over the limit for the rest of the minute with any throttler storage', async () => {
    const ai = service(new BlockingStorage() as unknown as ThrottlerStorage);
    expect(await ai.attempt(7)).toBeNull();
    expect(await ai.attempt(7)).toBeNull();
    const third = await ai.attempt(7);
    expect(third).not.toBeNull();
    expect(third).toBeGreaterThan(0);
    expect(await ai.attempt(7)).not.toBeNull();
    // Another agent has a limit of their own.
    expect(await ai.attempt(8)).toBeNull();
  });
});
