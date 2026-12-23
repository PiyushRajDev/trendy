import Redis from 'ioredis';
import {
  DEAD_LETTER_KEY,
  GROUP_NAME,
  STREAM_KEY,
  StreamConsumer,
} from '../../src/modules/events/consumers/stream.consumer';

// Needs a disposable Redis: every test empties the selected database.
const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15';
const PRODUCT = '550e8400-e29b-41d4-a716-446655440001';

describe('StreamConsumer (real Redis)', () => {
  let redis: Redis;
  let consumer: StreamConsumer;

  beforeEach(async () => {
    redis = new Redis(REDIS_URL);
    await redis.flushdb();
    consumer = new StreamConsumer(redis);
  });

  afterEach(async () => {
    await consumer.onModuleDestroy();
    await redis.quit();
  });

  const publish = (type: string, user = 'user-1') =>
    redis.xadd(
      STREAM_KEY,
      '*',
      ...['user_id', user, 'product_id', PRODUCT, 'event_type', type],
    );

  const pendingCount = async () =>
    ((await redis.xpending(STREAM_KEY, GROUP_NAME)) as [number])[0];

  async function until(check: () => Promise<boolean>) {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Condition was not met within 2s');
  }

  it('does not hold up other commands while it waits for events', async () => {
    await consumer.onModuleInit();
    await new Promise((r) => setTimeout(r, 100)); // let it block

    const start = performance.now();
    await redis.get('anything');
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('counts one purchase as one, and weights it only for trending', async () => {
    await consumer.onModuleInit();
    await publish('purchase');
    await until(
      async () => (await redis.scard('v1:metrics:dirty-products')) > 0,
    );

    expect(await redis.get(`v1:metrics:purchases:${PRODUCT}`)).toBe('1');
    expect(await redis.zscore('v1:trending:products', PRODUCT)).toBe('10');
    expect(await pendingCount()).toBe(0);
  });

  it('retries an event whose first consumer died, counting it once', async () => {
    await redis.xgroup('CREATE', STREAM_KEY, GROUP_NAME, '$', 'MKSTREAM');
    await publish('product_view');
    await redis.xreadgroup(
      ...(['GROUP', GROUP_NAME, 'dead-instance', 'COUNT', 1] as const),
      ...(['STREAMS', STREAM_KEY, '>'] as const),
    );
    expect(await pendingCount()).toBe(1);

    consumer.retryAfterMs = 0;
    await consumer.retryPending();
    await consumer.retryPending();

    expect(await pendingCount()).toBe(0);
    expect(await redis.get(`v1:metrics:product_views:${PRODUCT}`)).toBe('1');
  });

  it('keeps an event Redis rejects in the dead-letter stream', async () => {
    await redis.set(`v1:metrics:purchases:${PRODUCT}`, 'not a number');
    await consumer.onModuleInit();
    await publish('purchase');
    await until(async () => (await redis.xlen(DEAD_LETTER_KEY)) === 1);

    const [[, fields]] = await redis.xrange(DEAD_LETTER_KEY, '-', '+');
    expect(fields).toEqual(expect.arrayContaining(['purchase', PRODUCT]));
    expect(await pendingCount()).toBe(0);
  });

  it('gives up on an event that is delivered repeatedly but never finished', async () => {
    await redis.xgroup('CREATE', STREAM_KEY, GROUP_NAME, '$', 'MKSTREAM');
    const id = (await publish('purchase'))!;
    await redis.xreadgroup(
      ...(['GROUP', GROUP_NAME, 'crashes', 'COUNT', 1] as const),
      ...(['STREAMS', STREAM_KEY, '>'] as const),
    );
    for (let i = 0; i < 4; i++) {
      await redis.xclaim(STREAM_KEY, GROUP_NAME, 'crashes', 0, id);
    }

    consumer.retryAfterMs = 0;
    await consumer.retryPending();

    expect(await redis.xlen(DEAD_LETTER_KEY)).toBe(1);
    expect(await pendingCount()).toBe(0);
    expect(await redis.get(`v1:metrics:purchases:${PRODUCT}`)).toBeNull();
  });
});
