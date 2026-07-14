import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MexcModule } from '../mexc/mexc.module';
import { RedisModule } from '../redis/redis.module';
import { MarketStatsService } from './market-stats.service';

@Module({
  imports: [ConfigModule, MexcModule, RedisModule],
  providers: [MarketStatsService],
  exports: [MarketStatsService],
})
export class MarketModule {}
