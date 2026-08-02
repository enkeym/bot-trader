import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AutoTradeModule } from '../autotrade/auto-trade.module';
import { CapitalModule } from '../capital/capital.module';
import { DiagnosticsModule } from '../diagnostics/diagnostics.module';
import { MarketModule } from '../market/market.module';
import { FxModule } from '../fx/fx.module';
import { MexcModule } from '../mexc/mexc.module';
import { OrderModule } from '../order/order.module';
import { TelegramService } from './telegram.service';

@Module({
  imports: [
    ConfigModule,
    OrderModule,
    AutoTradeModule,
    MarketModule,
    CapitalModule,
    DiagnosticsModule,
    FxModule,
    MexcModule,
  ],
  providers: [TelegramService],
  exports: [TelegramService],
})
export class TelegramModule {}
