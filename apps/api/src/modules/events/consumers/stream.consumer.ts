import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import Redis from 'ioredis';
import { hostname } from 'node:os';
import { REDIS_CLIENT } from '../../../infrastructure/redis/redis.module';

export const STREAM_KEY = 'stream:events';
export const DEAD_LETTER_KEY = 'stream:events:dead';
export const GROUP_NAME = 'recommendations';

const CONSUMER_ID = `${hostname()}-${process.pid}`;
const BLOCK_MS = 2000;
const MAX_DELIVERIES = 5;

const TRENDING_KEY = 'v1:trending:products';
const TRENDING_TTL = 900; // 15 min
const RECENT_TTL = 604800; // 7 days
const RECENT_LENGTH = 20;

// How much each event counts towards the trending score, and which counter it
// adds one to. Counter names must match RecommendationService.flushMetrics.
const EVENTS: Record<string, { weight: number; counter: string }> = {
  product_view: { weight: 1, counter: 'product_views' },
  product_click: { weight: 2, counter: 'product_clicks' },
  add_to_cart: { weight: 5, counter: 'add_to_carts' },
  purchase: { weight: 10, counter: 'purchases' },
};

type StreamEntry = [id: string, fields: string[] | null];
type ReadGroupReply = [stream: string, entries: StreamEntry[]][] | null;

@Injectable()
export class StreamConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StreamConsumer.name);
  private running = false;
  private loop: Promise<void> = Promise.resolve();
  private reader?: Redis;

  /** How long an entry may sit unacknowledged before it is retried. */
  retryAfterMs = 30_000;

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async onModuleInit() {
    await this.createGroup();

    // XREADGROUP BLOCK holds its connection until an event arrives, and Redis
    // answers commands on one connection in order. On the shared client, every
    // cache read in the app would wait behind it.
    this.reader = this.redis.duplicate();
    this.reader.on('error', (e) => this.logger.error('Reader connection', e));

    this.running = true;
    this.loop = this.consume();
  }

  async onModuleDestroy() {
    this.running = false;
    this.reader?.disconnect(); // interrupts a blocked read
    await this.loop;
  }

  private async createGroup(): Promise<void> {
    try {
      await this.redis.xgroup(
        'CREATE',
        STREAM_KEY,
        GROUP_NAME,
        '$',
        'MKSTREAM',
      );
    } catch (e) {
      if (!(e instanceof Error) || !e.message.includes('BUSYGROUP')) throw e;
    }
  }

  private async consume(): Promise<void> {
    while (this.running) {
      try {
        await this.retryPending();

        const reply = (await this.reader!.xreadgroup(
          'GROUP',
          GROUP_NAME,
          CONSUMER_ID,
          'COUNT',
          50,
          'BLOCK',
          BLOCK_MS,
          'STREAMS',
          STREAM_KEY,
          '>',
        )) as ReadGroupReply;

        for (const [, entries] of reply ?? []) await this.handle(entries);
      } catch (e) {
        if (!this.running) return;
        this.logger.error('Stream read failed, retrying in 2s', e);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  private async handle(entries: StreamEntry[]): Promise<void> {
    for (const [id, fields] of entries) {
      try {
        await this.process(id, toObject(fields ?? []));
      } catch (e) {
        // Not acknowledged, so retryPending picks it up later.
        this.logger.warn(`Event ${id} failed and will be retried: ${e}`);
      }
    }
  }

  /**
   * Takes over events that were delivered but never acknowledged, either
   * because Redis was unreachable or because the instance that read them died.
   * An event that is never completed moves to a dead-letter stream, so one
   * that crashes the process cannot do so forever.
   */
  async retryPending(): Promise<void> {
    const pending = (await this.redis.xpending(
      STREAM_KEY,
      GROUP_NAME,
      'IDLE',
      this.retryAfterMs,
      '-',
      '+',
      50,
    )) as [id: string, consumer: string, idle: number, deliveries: number][];

    for (const [id, , , deliveries] of pending) {
      const [entry] = (await this.redis.xclaim(
        STREAM_KEY,
        GROUP_NAME,
        CONSUMER_ID,
        this.retryAfterMs,
        id,
      )) as StreamEntry[];

      if (!entry) continue; // another instance claimed it first

      if (deliveries >= MAX_DELIVERIES) {
        await this.redis
          .multi()
          .xadd(DEAD_LETTER_KEY, '*', 'original_id', id, ...(entry[1] ?? []))
          .xack(STREAM_KEY, GROUP_NAME, id)
          .exec();
        this.logger.error(`Event ${id} moved to ${DEAD_LETTER_KEY}`);
        continue;
      }

      await this.handle([entry]);
    }
  }

  private async process(
    id: string,
    event: Record<string, string>,
  ): Promise<void> {
    const { user_id: userId, product_id: productId, event_type: type } = event;
    const rule = EVENTS[type];

    if (!rule || !productId) {
      await this.redis.xack(STREAM_KEY, GROUP_NAME, id);
      return;
    }

    // The acknowledgement is in the same transaction as the updates, so losing
    // the connection part way through cannot count an event twice.
    const tx = this.redis
      .multi()
      .incr(`v1:metrics:${rule.counter}:${productId}`)
      .sadd('v1:metrics:dirty-products', productId)
      .zincrby(TRENDING_KEY, rule.weight, productId)
      .expire(TRENDING_KEY, TRENDING_TTL)
      .del(`v1:user:${userId}:recs`);

    if (type === 'product_view') {
      const recentKey = `v1:user:${userId}:recent`;
      tx.lpush(recentKey, productId)
        .ltrim(recentKey, 0, RECENT_LENGTH - 1)
        .expire(recentKey, RECENT_TTL);
    }

    const results = await tx.xack(STREAM_KEY, GROUP_NAME, id).exec();
    const failure = results?.find(([error]) => error)?.[0];

    // Redis transactions do not roll back: if one command is rejected, the
    // rest still run, including the acknowledgement. That only happens when a
    // key holds the wrong type, which a retry cannot fix, so keep the event
    // for inspection instead of losing it.
    if (failure) {
      await this.redis.xadd(
        DEAD_LETTER_KEY,
        '*',
        ...['original_id', id, 'error', failure.message],
        ...Object.entries(event).flat(),
      );
      this.logger.error(`Event ${id} was rejected: ${failure.message}`);
    }
  }
}

function toObject(fields: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) result[fields[i]] = fields[i + 1];
  return result;
}
