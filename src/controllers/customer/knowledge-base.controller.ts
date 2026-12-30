import { Controller, Get, Param, Query, Post, Body, Req, UseGuards } from '@nestjs/common';
import { KnowledgeBaseService } from '../../services/knowledge-base.service';
import { articleVoter } from '../../config/request-user';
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
  async search(@Query('q') query: string) {
    return this.kbService.searchArticles(query || '');
  }

  @Post('articles/:id/rate')
  async rateArticle(@Param('id') id: number, @Body('helpful') helpful: boolean, @Req() req: any) {
    await this.kbService.rateArticle(id, helpful, articleVoter(req));
    return { success: true };
  }
}
