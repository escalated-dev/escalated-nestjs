import {
  ArgumentsHost,
  CanActivate,
  Catch,
  ExceptionFilter,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../config/escalated.config';
import { McpSettings } from './mcp-settings';

/** scheme://host[:port], lower case, or null when the value is not a URL with a host. */
function normaliseOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (!url.protocol || !url.hostname) return null;
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Runs before the token check on the MCP endpoint:
 *
 * - 404 while the admin has not turned the MCP server on, so an install that
 *   never enables it has no endpoint that answers.
 * - 403 for a browser Origin that is neither this app's nor listed in
 *   `mcp.allowedOrigins` (the transport's DNS rebinding rule). Desktop and
 *   command-line clients send no Origin.
 */
@Injectable()
export class McpEndpointGuard implements CanActivate {
  constructor(
    private readonly settings: McpSettings,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!(await this.settings.enabled())) throw new NotFoundException();
    const request = context.switchToHttp().getRequest();
    const origin = request?.headers?.origin;
    if (typeof origin === 'string' && !this.originAllowed(origin, request)) {
      throw new ForbiddenException('This origin may not use the MCP endpoint.');
    }
    return true;
  }

  private originAllowed(origin: string, request: any): boolean {
    const given = origin.trim().replace(/\/+$/, '').toLowerCase();
    const host = request?.headers?.host;
    const own = host ? `${request?.protocol ?? 'http'}://${host}` : '';
    const candidates = [
      own,
      this.options.appUrl ?? '',
      ...(this.options.mcp?.allowedOrigins ?? []),
    ];
    return candidates.some(
      (candidate) => typeof candidate === 'string' && normaliseOrigin(candidate) === given,
    );
  }
}

/** A 401 from the token check on the MCP endpoint gets `WWW-Authenticate: Bearer`. */
@Catch(UnauthorizedException)
export class McpUnauthorizedFilter implements ExceptionFilter {
  catch(exception: UnauthorizedException, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse();
    const body = exception.getResponse();
    response.setHeader('WWW-Authenticate', 'Bearer realm="escalated"');
    response.status(401).json(typeof body === 'string' ? { statusCode: 401, message: body } : body);
  }
}
