import { INestApplication, Type, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

const redisUrl = new URL(
  process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15',
);

describe('HTTP API without Elasticsearch', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    process.env.REDIS_HOST = redisUrl.hostname;
    process.env.REDIS_PORT = redisUrl.port || '6379';
    process.env.ELASTICSEARCH_URL = 'http://127.0.0.1:1'; // nothing listens
    process.env.THROTTLE_LIMIT = '5';

    // Loaded here because AppModule reads THROTTLE_LIMIT when it is imported.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AppModule } = require('../../src/app.module') as {
      AppModule: Type;
    };
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
  });

  afterAll(() => app.close());

  it('stays live but reports not ready while a dependency is down', async () => {
    await request(app.getHttpServer()).get('/health/live').expect(200);
    const res = await request(app.getHttpServer())
      .get('/health/ready')
      .expect(503);
    expect(res.body.checks).toEqual({
      db: true,
      redis: true,
      elasticsearch: false,
    });
  });

  it('rejects an oversized page', () =>
    request(app.getHttpServer()).get('/search?limit=1000').expect(400));

  it('enforces the rate limit, except on health checks', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await request(app.getHttpServer()).get('/products');
      statuses.push(res.status);
    }
    expect(statuses[0]).toBe(200);
    expect(statuses[5]).toBe(429);
    await request(app.getHttpServer()).get('/health/live').expect(200);
  });
});
