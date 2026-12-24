import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { DataSource } from 'typeorm';
import { CacheService } from '../../src/modules/cache/services/cache.service';
import { ProductMetrics } from '../../src/modules/product/entities/product-metrics.entity';
import { ProductVariant } from '../../src/modules/product/entities/product-variant.entity';
import { Product } from '../../src/modules/product/entities/product.entity';
import { ProductService } from '../../src/modules/product/services/product.service';
import { RecommendationService } from '../../src/modules/recommendations/services/recommendation.service';

// Needs a disposable Redis and Postgres: both are emptied.
const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15';
const DATABASE_URL = process.env.TEST_DATABASE_URL;

describe('Postgres-backed services', () => {
  let redis: Redis;
  let db: DataSource;
  let products: ProductService;
  let recommendations: RecommendationService;

  beforeAll(async () => {
    if (!DATABASE_URL) throw new Error('Set TEST_DATABASE_URL');
    db = await new DataSource({
      type: 'postgres',
      url: DATABASE_URL,
      entities: [Product, ProductVariant, ProductMetrics],
      synchronize: true,
      dropSchema: true,
    }).initialize();
    redis = new Redis(REDIS_URL);
    const cache = new CacheService(redis);
    products = new ProductService(
      db.getRepository(Product),
      db.getRepository(ProductVariant),
      db.getRepository(ProductMetrics),
      db,
      { emit: jest.fn() } as any,
      cache,
    );
    recommendations = new RecommendationService(cache, products, db);
  });

  beforeEach(() => redis.flushdb());
  afterAll(async () => {
    await db.destroy();
    await redis.quit();
  });

  const create = () =>
    products.create({
      name: 'Kurta',
      brand: 'Biba',
      category: 'Ethnic',
      tags: ['cotton'],
    });

  it('a partial update leaves the other fields alone', async () => {
    const product = await create();
    const updated = await products.update(
      product.id,
      { name: 'Silk Kurta', version: product.version },
      product.version,
    );
    expect(updated).toMatchObject({
      name: 'Silk Kurta',
      brand: 'Biba',
      tags: ['cotton'],
    });
  });

  it('an update based on an old version is rejected', async () => {
    const product = await create();
    await products.update(product.id, { name: 'A' } as any, product.version);
    await expect(
      products.update(product.id, { name: 'B' } as any, product.version),
    ).rejects.toThrow('Version mismatch');
  });

  it('metrics survive a failed database write', async () => {
    const id = randomUUID();
    await redis.set(`v1:metrics:purchases:${id}`, 3);
    await redis.sadd('v1:metrics:dirty-products', id);

    const query = jest
      .spyOn(db, 'query')
      .mockRejectedValueOnce(new Error('connection lost'));
    await recommendations.flushMetrics();
    query.mockRestore();
    await recommendations.flushMetrics();

    const row = await db
      .getRepository(ProductMetrics)
      .findOneByOrFail({ product_id: id });
    expect(row.purchases_count).toBe(3);
  });
});
