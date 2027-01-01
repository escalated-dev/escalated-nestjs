import { createHash } from 'crypto';
import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { idFilter, optionalText, pageNumber, positiveInt } from '../config/request-fields';
import { KbCategory } from '../entities/kb-category.entity';
import { KbArticle } from '../entities/kb-article.entity';
import { SsoMessageIdsService } from './sso-message-ids.service';
import { containsPattern, likeContains } from './like-pattern';

/** How long a reader's vote on an article is remembered. */
const VOTE_MEMORY_SECONDS = 365 * 86_400;

/** Votes remembered in the process while the table for them is missing. */
const MAX_VOTES_IN_MEMORY = 10_000;

@Injectable()
export class KnowledgeBaseService {
  private readonly logger = new Logger(KnowledgeBaseService.name);
  private readonly votes = new Set<string>();

  constructor(
    @InjectRepository(KbCategory)
    private readonly categoryRepo: Repository<KbCategory>,
    @InjectRepository(KbArticle)
    private readonly articleRepo: Repository<KbArticle>,
    @Optional() private readonly usedIds?: SsoMessageIdsService,
  ) {}

  // Categories
  async findAllCategories(): Promise<KbCategory[]> {
    return this.categoryRepo.find({
      where: { isActive: true },
      order: { sortOrder: 'ASC' },
      relations: { articles: true },
    });
  }

  /** The same for readers: only published articles. */
  async findPublicCategories(): Promise<KbCategory[]> {
    const categories = await this.findAllCategories();
    for (const category of categories) {
      category.articles = category.articles.filter((article) => article.status === 'published');
    }
    return categories;
  }

  async findCategoryById(id: number): Promise<KbCategory> {
    const category = await this.categoryRepo.findOne({
      where: { id },
      relations: { articles: true },
    });
    if (!category) throw new NotFoundException(`Category #${id} not found`);
    return category;
  }

  async createCategory(data: Partial<KbCategory>): Promise<KbCategory> {
    const category = this.categoryRepo.create(data);
    return this.categoryRepo.save(category);
  }

  async updateCategory(id: number, data: Partial<KbCategory>): Promise<KbCategory> {
    await this.findCategoryById(id);
    await this.categoryRepo.update(id, data);
    return this.findCategoryById(id);
  }

  async deleteCategory(id: number): Promise<void> {
    const category = await this.findCategoryById(id);
    await this.categoryRepo.remove(category);
  }

  // Articles
  async findAllArticles(filters?: {
    categoryId?: number;
    status?: string;
    search?: string;
    page?: number;
    perPage?: number;
  }): Promise<{ data: KbArticle[]; total: number }> {
    const qb = this.articleRepo
      .createQueryBuilder('article')
      .leftJoinAndSelect('article.category', 'category');

    if (filters?.categoryId) {
      qb.andWhere('article.categoryId = :categoryId', {
        categoryId: idFilter(filters.categoryId),
      });
    }

    if (filters?.status) {
      qb.andWhere('article.status = :status', { status: filters.status });
    }

    const search = optionalText(filters?.search);
    if (search) {
      qb.andWhere(
        `(${likeContains('article.title', 'search')} OR ${likeContains('article.content', 'search')})`,
        { search: containsPattern(search) },
      );
    }

    qb.orderBy('article.sortOrder', 'ASC');

    const page = pageNumber(filters?.page);
    const perPage = positiveInt(filters?.perPage, 25);
    qb.skip((page - 1) * perPage).take(perPage);

    const [data, total] = await qb.getManyAndCount();
    return { data, total };
  }

  async findArticleById(id: number): Promise<KbArticle> {
    const article = await this.articleRepo.findOne({
      where: { id },
      relations: { category: true },
    });
    if (!article) throw new NotFoundException(`Article #${id} not found`);
    return article;
  }

  async findArticleBySlug(slug: string): Promise<KbArticle> {
    const article = await this.articleRepo.findOne({
      where: { slug, status: 'published' },
      relations: { category: true },
    });
    if (!article) throw new NotFoundException(`Article not found`);

    // Increment view count
    await this.articleRepo.update(article.id, { viewCount: () => 'viewCount + 1' });

    return article;
  }

  async createArticle(data: Partial<KbArticle>): Promise<KbArticle> {
    const article = this.articleRepo.create(data);
    if (data.status === 'published') {
      article.publishedAt = new Date();
    }
    return this.articleRepo.save(article);
  }

  async updateArticle(id: number, data: Partial<KbArticle>): Promise<KbArticle> {
    const existing = await this.findArticleById(id);

    if (data.status === 'published' && existing.status !== 'published') {
      data.publishedAt = new Date();
    }

    await this.articleRepo.update(id, data);
    return this.findArticleById(id);
  }

  async deleteArticle(id: number): Promise<void> {
    const article = await this.findArticleById(id);
    await this.articleRepo.remove(article);
  }

  /**
   * Counts a reader's vote on a published article. A `voter` (`user:<id>` or
   * `ip:<address>`) counts once per article for a year; later votes are
   * ignored.
   */
  async rateArticle(id: number, helpful: boolean, voter?: string): Promise<void> {
    const article = await this.findArticleById(id);
    if (article.status !== 'published') throw new NotFoundException('Article not found');
    const key = createHash('sha256').update(`${article.id}|${voter}`).digest('hex');
    if (voter && !(await this.claimVote(key))) return;
    try {
      await this.articleRepo.update(
        article.id,
        helpful
          ? { helpfulCount: () => 'helpfulCount + 1' }
          : { notHelpfulCount: () => 'notHelpfulCount + 1' },
      );
    } catch (error) {
      // Not counted, so the reader may try again.
      this.votes.delete(key);
      if (voter) await this.usedIds?.consume('article_vote', key).catch(() => false);
      throw error;
    }
  }

  /**
   * True for a reader's first vote. Votes are kept in
   * `escalated_sso_message_ids`; an install without SSO may not have that
   * table, and then this process remembers the latest ones.
   */
  private async claimVote(key: string): Promise<boolean> {
    if (this.votes.has(key)) return false;
    if (this.usedIds) {
      try {
        const until = Math.floor(Date.now() / 1000) + VOTE_MEMORY_SECONDS;
        if (await this.usedIds.claim('article_vote', key, until)) return true;
        // `claim` answers false for any failed insert, not only for a second vote.
        if (await this.usedIds.pending('article_vote', key)) return false;
        throw new Error('the vote could not be stored');
      } catch (error) {
        if (!this.votes.size) {
          this.logger.warn(
            `Article votes are remembered only in memory, because escalated_sso_message_ids cannot be used: ${(error as Error)?.message}`,
          );
        }
        // Another request with the same vote may have been here meanwhile.
        if (this.votes.has(key)) return false;
      }
    }
    if (this.votes.size >= MAX_VOTES_IN_MEMORY) {
      this.votes.delete(this.votes.values().next().value!);
    }
    this.votes.add(key);
    return true;
  }

  // Public endpoint for widget
  async searchArticles(query: string): Promise<KbArticle[]> {
    return this.articleRepo
      .createQueryBuilder('article')
      .where('article.status = :status', { status: 'published' })
      .andWhere(
        `(${likeContains('article.title', 'query')} OR ${likeContains('article.content', 'query')})`,
        { query: containsPattern(query) },
      )
      .orderBy('article.viewCount', 'DESC')
      .take(10)
      .getMany();
  }

  /**
   * Knowledge-base search for agents (ADR 2026-11-05-agent-panel-data,
   * section 5): published articles whose title or body contains the term
   * (case-insensitive, `%` and `_` literal), title matches first, then the
   * most recently updated.
   */
  async searchForAgents(term: string, limit: number): Promise<KbArticle[]> {
    const pattern = containsPattern(term);
    return (
      this.articleRepo
        .createQueryBuilder('article')
        .leftJoinAndSelect('article.category', 'category')
        .where('article.status = :status', { status: 'published' })
        .andWhere(
          `(${likeContains('article.title', 'kbTerm')} OR ${likeContains('article.content', 'kbTerm')})`,
          { kbTerm: pattern },
        )
        .orderBy(`CASE WHEN ${likeContains('article.title', 'kbTerm')} THEN 0 ELSE 1 END`, 'ASC')
        .addOrderBy('article.updatedAt', 'DESC')
        .addOrderBy('article.id', 'DESC')
        // A many-to-one join cannot multiply rows, so a plain LIMIT is exact.
        .limit(limit)
        .getMany()
    );
  }
}
