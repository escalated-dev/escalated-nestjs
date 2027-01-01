import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Query,
  Post,
  Body,
  Req,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { KnowledgeBaseService } from '../../services/knowledge-base.service';
import { optionalText } from '../../config/request-fields';
import { articleVoter, helpfulVote } from '../../config/request-user';
import { EscalatedCustomerKnowledgeBaseGuard } from '../../guards/escalated-route.guard';

/**
 * The customer knowledge base as JSON. Public unless `customerRouteGuards` is
 * set, when it runs `customerGuard` and those guards.
 */
@UseGuards(EscalatedCustomerKnowledgeBaseGuard)
@Controller('escalated/customer/kb')
export class CustomerKnowledgeBaseController {
  constructor(private readonly kbService: KnowledgeBaseService) {}

  @Get('categories')
  async listCategories() {
    return this.kbService.findPublicCategories();
  }

  @Get('articles')
  async listArticles(@Query() filters: any) {
    return this.kbService.findAllArticles({ ...filters, status: 'published' });
  }

  @Get('articles/:slug')
  async showArticle(@Param('slug') slug: string) {
    return this.kbService.findArticleBySlug(slug);
  }

  @Get('search')
  async search(@Query('q') query: unknown) {
    return this.kbService.searchArticles(optionalText(query) ?? '');
  }

  @Post('articles/:id/rate')
  async rateArticle(
    @Param('id', ParseIntPipe) id: number,
    @Body('helpful') helpful: unknown,
    @Req() req: any,
  ) {
    const value = helpfulVote(helpful);
    if (value === null) {
      const message = 'The helpful field must be true or false.';
      throw new UnprocessableEntityException({ message, errors: { helpful: [message] } });
    }
    await this.kbService.rateArticle(id, value, articleVoter(req));
    return { success: true };
  }
}
