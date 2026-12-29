import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as crypto from 'crypto';
import { AgentProfile } from '../entities/agent-profile.entity';
import { ApiToken } from '../entities/api-token.entity';
import { comparableUserId, type UserId } from '../config/user-id-column';

/**
 * The value stored for an API token: the SHA-256 hex digest of the plain
 * token, as escalated-laravel stores it. The plain token is returned once, on
 * creation; lookups hash what the client sends.
 */
export function hashApiToken(plainTextToken: string): string {
  return crypto.createHash('sha256').update(plainTextToken).digest('hex');
}

/** The kind of the tokens agents make for their AI assistants (docs/mcp.md). */
export const MCP_TOKEN_KIND = 'mcp';

/** The guard and the service both use the profile's current state on each token lookup. */
export async function findActiveApiToken(
  repo: Repository<ApiToken>,
  plain: string,
): Promise<ApiToken | null> {
  const token = await repo.findOneBy({ token: hashApiToken(plain), isActive: true });
  if (
    !token ||
    (await repo.manager.existsBy(AgentProfile, { userId: token.userId, isActive: false }))
  ) {
    return null;
  }
  return token;
}

@Injectable()
export class ApiTokenService {
  constructor(
    @InjectRepository(ApiToken)
    private readonly tokenRepo: Repository<ApiToken>,
  ) {}

  async findAll(userId?: UserId): Promise<ApiToken[]> {
    const where: any = {};
    if (userId) where.userId = comparableUserId(userId);
    return this.tokenRepo.find({ where, order: { createdAt: 'DESC' } });
  }

  async findById(id: number): Promise<ApiToken> {
    const token = await this.tokenRepo.findOne({ where: { id } });
    if (!token) throw new NotFoundException(`API Token #${id} not found`);
    return token;
  }

  async create(data: {
    name: string;
    userId: UserId;
    abilities?: string[];
    expiresAt?: Date;
    /** `mcp` for a token that works only on the MCP endpoint (docs/mcp.md). */
    kind?: string | null;
  }): Promise<{ token: ApiToken; plainTextToken: string }> {
    const plainTextToken = crypto.randomBytes(40).toString('hex');

    const token = this.tokenRepo.create({
      name: data.name,
      token: hashApiToken(plainTextToken),
      userId: data.userId,
      abilities: data.abilities || ['*'],
      expiresAt: data.expiresAt,
      kind: data.kind ?? null,
    });

    const saved = await this.tokenRepo.save(token);
    return { token: saved, plainTextToken };
  }

  async revoke(id: number): Promise<void> {
    await this.findById(id);
    await this.tokenRepo.update(id, { isActive: false });
  }

  async delete(id: number): Promise<void> {
    const token = await this.findById(id);
    await this.tokenRepo.remove(token);
  }

  async validate(tokenStr: string, requiredAbility?: string): Promise<ApiToken | null> {
    const token = await findActiveApiToken(this.tokenRepo, tokenStr);

    if (!token) return null;
    if (token.expiresAt && new Date(token.expiresAt) < new Date()) return null;
    // An MCP token works only on the MCP endpoint, which uses ApiTokenGuard.
    if (token.kind === MCP_TOKEN_KIND) return null;

    if (requiredAbility && !tokenHasAbility(token, requiredAbility)) {
      return null;
    }

    await this.tokenRepo.update(token.id, { lastUsedAt: new Date() });
    return token;
  }
}

/** True when the token grants `ability`, directly or through `*`. */
export function tokenHasAbility(token: Pick<ApiToken, 'abilities'>, ability: string): boolean {
  const abilities = Array.isArray(token.abilities) ? token.abilities : [];
  return abilities.includes('*') || abilities.includes(ability);
}
