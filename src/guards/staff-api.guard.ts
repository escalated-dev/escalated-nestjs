import {
  CanActivate,
  ExecutionContext,
  Injectable,
  HttpException,
  Inject,
  ForbiddenException,
} from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import {
  ESCALATED_OPTIONS,
  ESCALATED_THROTTLER_STORAGE,
  EscalatedModuleOptions,
} from '../config/escalated.config';
import { ApiTokenGuard } from './api-token.guard';
import { AccessControlService } from '../access/access-control.service';

@Injectable()
export class StaffApiGuard implements CanActivate {
  constructor(
    private readonly tokens: ApiTokenGuard,
    private readonly access: AccessControlService,
    @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions,
    @Inject(ESCALATED_THROTTLER_STORAGE) private readonly storage: ThrottlerStorage,
  ) {}
  async canActivate(ctx: ExecutionContext) {
    const http = ctx.switchToHttp(),
      req = http.getRequest(),
      res = http.getResponse();
    await this.tokens.canActivate(ctx);
    if (req.method === 'DELETE') {
      const owner = await this.options.ticketAccess?.resolveUser?.(req.apiUserId);
      if (!owner?.isAdmin || String(owner.id) !== String(req.apiUserId))
        throw new ForbiddenException();
    }
    const store = this.options.guestRateLimit?.storage ?? this.storage;
    const limit = 60;
    const usage = await store.increment(
      'staff:' + req.apiToken.id,
      60000,
      limit,
      60000,
      'staff-api',
    );
    res.header('Cache-Control', 'no-store');
    res.header('X-RateLimit-Limit', String(limit));
    res.header('X-RateLimit-Remaining', String(Math.max(0, limit - usage.totalHits)));
    if (usage.isBlocked) {
      const retry = Math.max(1, usage.timeToBlockExpire);
      res.header('Retry-After', String(retry));
      throw new HttpException({ message: 'Too many requests.', retry_after: retry }, 429);
    }
    const grants = await this.access.tokenPermissions(req.apiUserId);
    req.requireStaff = (...permissions: string[]) => {
      if (grants !== null && permissions.some((p) => !grants.includes(p)))
        throw new ForbiddenException();
    };
    return true;
  }
}

@Injectable()
export class ValidateTokenGuard implements CanActivate {
  constructor(private readonly staff: StaffApiGuard) {}
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    if (req.body?.token && !req.headers.authorization) return true;
    return this.staff.canActivate(ctx);
  }
}
