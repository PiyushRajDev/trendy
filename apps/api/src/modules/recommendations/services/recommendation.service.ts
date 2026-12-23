import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Cron } from '@nestjs/schedule';
import { CacheService } from '../../cache/services/cache.service';
import { ProductService } from '../../product/services/product.service';

const RECS_TTL = 300; // 5 min
const DIRTY_KEY = 'v1:metrics:dirty-products';

// In the same order as the columns in flushMetrics.
const COUNTERS = [
  'product_views',
  'product_clicks',
  'add_to_carts',
  'purchases',
];

const counterKey = (counter: string, productId: string) =>
  `v1:metrics:${counter}:${productId}`;

@Injectable()
export class RecommendationService {
  private readonly logger = new Logger(RecommendationService.name);

  constructor(
    private readonly cache: CacheService,
    private readonly productService: ProductService,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  async getForUser(userId: string): Promise<any[]> {
    const cacheKey = `v1:user:${userId}:recs`;
    const cached = await this.cache.get(cacheKey);
    if (cached) return JSON.parse(cached);

    const recentIds = await this.cache.lRange(
      `v1:user:${userId}:recent`,
      0,
      19,
    );
    const trending = await this.getTrendingRaw(50);

    const scored = trending.map(({ id, score }) => ({
      id,
      score: recentIds.includes(id) ? score * 1.2 : score, // personalization boost
    }));
    scored.sort((a, b) => b.score - a.score);

    const topIds = scored.slice(0, 10).map((p) => p.id);
    const products = await this.productService.findByIds(topIds);

    // Preserve score-sorted order (findByIds does not guarantee input order)
    const idIndex = new Map(topIds.map((id, i) => [id, i]));
    products.sort(
      (a, b) => (idIndex.get(a.id) ?? 999) - (idIndex.get(b.id) ?? 999),
    );

    await this.cache.set(cacheKey, JSON.stringify(products), RECS_TTL);
    return products;
  }

  async getTrending(limit = 10): Promise<any[]> {
    const raw = await this.getTrendingRaw(limit);
    return this.productService.findByIds(raw.map((r) => r.id));
  }

  private async getTrendingRaw(
    limit: number,
  ): Promise<Array<{ id: string; score: number }>> {
    const raw = await this.cache.zRevRangeWithScores(
      'v1:trending:products',
      0,
      limit - 1,
    );
    const result: Array<{ id: string; score: number }> = [];
    for (let i = 0; i < raw.length; i += 2) {
      result.push({ id: raw[i], score: parseFloat(raw[i + 1]) });
    }
    return result;
  }

  // Moves the Redis counters into Postgres every 30s.
  @Cron('*/30 * * * * *')
  async flushMetrics(): Promise<void> {
    const productIds = await this.cache.sMembers(DIRTY_KEY);
    let flushed = 0;

    for (const productId of productIds) {
      // Clear the flag before reading. An event that lands in between sets it
      // again, so its count is picked up by the next run.
      await this.cache.sRem(DIRTY_KEY, productId);

      const counts: number[] = [];
      for (const counter of COUNTERS) {
        const value = await this.cache.getDel(counterKey(counter, productId));
        counts.push(Number(value ?? 0));
      }
      if (counts.every((count) => count === 0)) continue;

      try {
        await this.dataSource.query(
          `INSERT INTO product_metrics
             (product_id, views_count, clicks_count, cart_adds_count, purchases_count, updated_at)
           VALUES ($1,$2,$3,$4,$5,NOW())
           ON CONFLICT (product_id) DO UPDATE SET
             views_count     = product_metrics.views_count + EXCLUDED.views_count,
             clicks_count    = product_metrics.clicks_count + EXCLUDED.clicks_count,
             cart_adds_count = product_metrics.cart_adds_count + EXCLUDED.cart_adds_count,
             purchases_count = product_metrics.purchases_count + EXCLUDED.purchases_count,
             updated_at      = NOW()`,
          [productId, ...counts],
        );
        flushed++;
      } catch (e) {
        // The counters are already deleted, so put them back for the next run.
        for (const [i, counter] of COUNTERS.entries()) {
          if (counts[i]) {
            await this.cache.incrBy(counterKey(counter, productId), counts[i]);
          }
        }
        await this.cache.sAdd(DIRTY_KEY, productId);
        this.logger.error(`Could not save metrics for ${productId}: ${e}`);
      }
    }

    if (flushed) this.logger.debug(`Flushed metrics for ${flushed} products`);
  }
}
