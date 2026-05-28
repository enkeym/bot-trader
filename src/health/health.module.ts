import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiModule } from '../ai/ai.module';
import { BankModule } from '../bank/bank.module';
import { BinanceModule } from '../binance/binance.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { ExchangeModule } from '../exchange/exchange.module';
import { OracleModule } from '../oracle/oracle.module';
import { RedisModule } from '../redis/redis.module';
import { HealthCheckService } from './health-check.service';

@Module({
  imports: [
    ConfigModule,
    DrizzleModule,
    RedisModule,
    ExchangeModule,
    BinanceModule,
    AiModule,
    OracleModule,
    BankModule,
  ],
  providers: [HealthCheckService],
  exports: [HealthCheckService],
})
export class HealthModule {}
