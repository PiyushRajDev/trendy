import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';

import { AppThrottlerGuard } from './common/guards/throttler.guard';

import { DatabaseModule } from './infrastructure/database/database.module';
import { RedisModule } from './infrastructure/redis/redis.module';
import { ElasticsearchInfraModule } from './infrastructure/elasticsearch/elasticsearch.module';
import { LoggerModule } from './infrastructure/logger/logger.module';

import { ProductModule } from './modules/product/product.module';
import { SearchModule } from './modules/search/search.module';
import { EventsModule } from './modules/events/events.module';
import { RecommendationsModule } from './modules/recommendations/recommendations.module';
import { CacheModule } from './modules/cache/cache.module';
import { HealthModule } from './modules/health/health.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot({ wildcard: true }),
    ScheduleModule.forRoot(),
    ThrottlerModule.forRoot([
      { ttl: 60_000, limit: Number(process.env.THROTTLE_LIMIT ?? 100) },
    ]),
    DatabaseModule,
    RedisModule,
    ElasticsearchInfraModule,
    LoggerModule,
    ProductModule,
    SearchModule,
    EventsModule,
    RecommendationsModule,
    CacheModule,
    HealthModule,
  ],
  // Importing ThrottlerModule only configures limits; the guard enforces them.
  providers: [{ provide: APP_GUARD, useClass: AppThrottlerGuard }],
})
export class AppModule {}
