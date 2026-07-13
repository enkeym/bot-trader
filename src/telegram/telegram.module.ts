import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AutoTradeModule } from '../autotrade/auto-trade.module';
import { CapitalModule } from '../capital/capital.module';
import { MarketModule } from '../market/market.module';
import { FxModule } from '../fx/fx.module';
import { OrderModule } from '../order/order.module';
import { RiskModule } from '../risk/risk.module';
import { TelegramService } from './telegram.service';

@Module({
  imports: [
    ConfigModule,
    OrderModule,
    AutoTradeModule,
    MarketModule,
    CapitalModule,
    FxModule,
    RiskModule,
  ],
  providers: [TelegramService],
  exports: [TelegramService],
})
export class TelegramModule {}
