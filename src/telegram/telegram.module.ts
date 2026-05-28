import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiModule } from '../ai/ai.module';
import { AutoTradeModule } from '../autotrade/auto-trade.module';
import { BankModule } from '../bank/bank.module';
import { HealthModule } from '../health/health.module';
import { MarketModule } from '../market/market.module';
import { OrderModule } from '../order/order.module';
import { OracleModule } from '../oracle/oracle.module';
import { PairScannerModule } from '../pair-scanner/pair-scanner.module';
import { TelegramService } from './telegram.service';

@Module({
  imports: [
    ConfigModule,
    OrderModule,
    AutoTradeModule,
    MarketModule,
    BankModule,
    OracleModule,
    PairScannerModule,
    AiModule,
    HealthModule,
  ],
  providers: [TelegramService],
  exports: [TelegramService],
})
export class TelegramModule {}
