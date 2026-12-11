import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { requireUserId } from '../../config/request-user';
import type { UserId } from '../../config/user-id-column';
import type { Ticket } from '../../entities/ticket.entity';
import { EscalatedAgentGuard } from '../../guards/escalated-route.guard';
import {
  AiAssistService,
  MAX_REWRITE_CHARACTERS,
  REWRITE_ACTIONS,
  type RewriteAction,
} from '../../services/ai/ai-assist.service';
import { AiProviderError } from '../../services/ai/ai-drivers';
import { AiSettings } from '../../services/ai/ai-settings';
import { BrowserFormGuard, UiValidationException } from '../../ui/inertia.interceptor';
import { UiDataService } from '../../ui/ui-data.service';

/**
 * AI assist for agents (docs/ai-assist.md). Each endpoint answers 404 while
 * AI assist or its feature is off (before anything is sent anywhere), 404 for
 * a ticket the agent cannot see, 429 over the per-agent rate limit and 422
 * with a readable message when the provider fails. Nothing is sent or saved
 * on the ticket: the answer goes back to the agent's browser only.
 */
@UseGuards(EscalatedAgentGuard, BrowserFormGuard)
@Controller('escalated/agent')
export class AgentAiAssistController {
  constructor(
    private readonly settings: AiSettings,
    private readonly assist: AiAssistService,
    private readonly ui: UiDataService,
  ) {}

  @Post('tickets/:ticket/ai/suggest-reply')
  @HttpCode(200)
  async suggestReply(
    @Param('ticket') param: string,
    @Req() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    await this.enabled('suggest_reply');
    const ticket = await this.ticket(param);
    const agent = requireUserId(req);
    return this.answer(agent, res, async () => ({
      draft: await this.assist.suggestReply(ticket, agent),
    }));
  }

  @Post('tickets/:ticket/ai/summarize')
  @HttpCode(200)
  async summarize(
    @Param('ticket') param: string,
    @Req() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    await this.enabled('summarize');
    const ticket = await this.ticket(param);
    const agent = requireUserId(req);
    return this.answer(agent, res, async () => ({
      summary: await this.assist.summarize(ticket, agent),
    }));
  }

  @Post('ai/rewrite')
  @HttpCode(200)
  async rewrite(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: any) {
    await this.enabled('rewrite');
    const input: Record<string, unknown> = body && typeof body === 'object' ? body : {};
    const errors: Record<string, string> = {};

    const text = input.text;
    if (typeof text !== 'string' || text.trim() === '') errors.text = 'The text field is required.';
    else if (Array.from(text).length > MAX_REWRITE_CHARACTERS) {
      errors.text = `The text field must not be greater than ${MAX_REWRITE_CHARACTERS} characters.`;
    }

    const action = input.action;
    if (typeof action !== 'string' || action === '')
      errors.action = 'The action field is required.';
    else if (!(REWRITE_ACTIONS as readonly string[]).includes(action)) {
      errors.action = 'The selected action is invalid.';
    }

    const language = input.language;
    if (language != null && typeof language !== 'string') {
      errors.language = 'The language field must be a string.';
    } else if (typeof language === 'string' && Array.from(language).length > 60) {
      errors.language = 'The language field must not be greater than 60 characters.';
    } else if (action === 'translate' && (typeof language !== 'string' || language.trim() === '')) {
      errors.language = 'The language field is required when action is translate.';
    }
    if (Object.keys(errors).length) throw new UiValidationException(errors);

    const agent = requireUserId(req);
    return this.answer(agent, res, async () => ({
      text: await this.assist.rewrite(
        text as string,
        action as RewriteAction,
        typeof language === 'string' && language.trim() !== '' ? language : null,
        agent,
      ),
    }));
  }

  private async enabled(feature: string): Promise<void> {
    if (!(await this.settings.featureEnabled(feature))) throw new NotFoundException();
  }

  /**
   * The ticket by id or reference. The lookup runs under ticket visibility,
   * so a ticket the agent cannot see is a 404, as on the ticket page.
   */
  private async ticket(param: string): Promise<Ticket> {
    return this.ui.ticket(param);
  }

  private async answer(
    agent: UserId,
    res: any,
    call: () => Promise<Record<string, string>>,
  ): Promise<Record<string, string>> {
    const retryAfter = await this.assist.attempt(agent);
    if (retryAfter !== null) {
      res?.header?.('Retry-After', String(retryAfter));
      throw new HttpException({ message: 'Too many AI requests. Try again in a minute.' }, 429);
    }
    try {
      return await call();
    } catch (error) {
      if (error instanceof AiProviderError) {
        throw new HttpException({ message: error.message }, 422);
      }
      throw error;
    }
  }
}
