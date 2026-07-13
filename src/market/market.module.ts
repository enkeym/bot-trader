import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BybitModule } from '../bybit/bybit.module';
import { RedisModule } from '../redis/redis.module';
import { MarketStatsService } from './market-stats.service';

@Module({
  imports: [ConfigModule, BybitModule, RedisModule],
  providers: [MarketStatsService],
  exports: [MarketStatsService],
})
export class MarketModule {}
