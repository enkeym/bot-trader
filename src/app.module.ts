import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import configuration from './config/configuration';
import { validateEnv } from './config/env.validation';
import { AiModule } from './ai/ai.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuditModule } from './audit/audit.module';
import { BankModule } from './bank/bank.module';
import { ExchangeModule } from './exchange/exchange.module';
import { OracleModule } from './oracle/oracle.module';
import { OrderModule } from './order/order.module';
import { PairScannerModule } from './pair-scanner/pair-scanner.module';
import { DrizzleModule } from './drizzle/drizzle.module';
import { RedisModule } from './redis/redis.module';
import { RiskModule } from './risk/risk.module';
import { StrategyModule } from './strategy/strategy.module';
import { TelegramModule } from './telegram/telegram.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
      validate: validateEnv,
    }),
    ScheduleModule.forRoot(),
    DrizzleModule,
    RedisModule,
    AuditModule,
    ExchangeModule,
    OracleModule,
    BankModule,
    RiskModule,
    StrategyModule,
    AiModule,
    PairScannerModule,
    OrderModule,
    TelegramModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
