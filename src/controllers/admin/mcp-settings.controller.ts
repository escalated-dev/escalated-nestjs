import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Optional,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ESCALATED_OPTIONS, type EscalatedModuleOptions } from '../../config/escalated.config';
import { EscalatedAdminGuard } from '../../guards/escalated-route.guard';
import {
  MCP_ALLOW_CUSTOMER_REPLIES,
  MCP_ALLOW_TICKET_UPDATES,
  MCP_ENABLED,
  McpSettings,
  type McpSettingValues,
} from '../../mcp/mcp-settings';
import { back, inertia } from '../../ui/inertia';
import { BrowserFormGuard, EscalatedUi, UiValidationException } from '../../ui/inertia.interceptor';
import { wantsPage } from '../../ui/request';
import { routeUrl } from '../../ui/routes';

function asBoolean(value: unknown): boolean | undefined {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return undefined;
}

/** Admin > Settings > MCP server: whether agents may connect AI assistants, and what those may do. */
@UseGuards(EscalatedAdminGuard, BrowserFormGuard)
@EscalatedUi()
@Controller('escalated/admin/settings/mcp')
export class McpSettingsController {
  constructor(
    private readonly settings: McpSettings,
    @Optional() @Inject(ESCALATED_OPTIONS) private readonly options: EscalatedModuleOptions = {},
  ) {}

  @Get()
  async index(@Req() req: any) {
    const props = {
      settings: await this.settings.all(),
      mcp_url: this.settings.endpointUrl(req),
      connect_url: routeUrl('escalated.agent.mcp.index'),
      update_url: routeUrl('escalated.admin.settings.mcp.update'),
    };
    return wantsPage(this.options, req) ? inertia('Escalated/Admin/Settings/Mcp', props) : props;
  }

  @Post()
  @HttpCode(200)
  async update(@Body() body: any, @Req() req: any) {
    const input: Record<string, unknown> = body && typeof body === 'object' ? body : {};
    const errors: Record<string, string> = {};
    const values: Partial<McpSettingValues> = {};
    for (const key of [
      MCP_ENABLED,
      MCP_ALLOW_CUSTOMER_REPLIES,
      MCP_ALLOW_TICKET_UPDATES,
    ] as const) {
      const raw = input[key];
      if (raw === undefined || raw === null || raw === '') {
        errors[key] = `The ${key.replace(/_/g, ' ')} field is required.`;
        continue;
      }
      const value = asBoolean(raw);
      if (value === undefined)
        errors[key] = `The ${key.replace(/_/g, ' ')} field must be true or false.`;
      else values[key] = value;
    }
    if (Object.keys(errors).length) throw new UiValidationException(errors);

    await this.settings.save(values);
    const message = 'MCP settings updated.';
    return wantsPage(this.options, req)
      ? back(routeUrl('escalated.admin.settings.mcp'), { success: message })
      : { message, settings: await this.settings.all() };
  }
}
