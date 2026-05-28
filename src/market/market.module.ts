import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ExchangeModule } from '../exchange/exchange.module';
import { RedisModule } from '../redis/redis.module';
import { MarketStatsService } from './market-stats.service';

@Module({
  imports: [ConfigModule, ExchangeModule, RedisModule],
  providers: [MarketStatsService],
  exports: [MarketStatsService],
})
export class MarketModule {}
