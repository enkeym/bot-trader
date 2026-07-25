import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MexcModule } from '../mexc/mexc.module';
import { CapitalModule } from '../capital/capital.module';
import { MarketModule } from '../market/market.module';
import { StrategyModule } from '../strategy/strategy.module';
import { OrderIntentService } from './order-intent.service';
import { RebalanceService } from './rebalance.service';
import { TradeExportService } from './trade-export.service';

@Module({
  imports: [
    ConfigModule,
    StrategyModule,
    MexcModule,
    MarketModule,
    CapitalModule,
  ],
  providers: [OrderIntentService, RebalanceService, TradeExportService],
  exports: [OrderIntentService, RebalanceService, TradeExportService],
})
export class OrderModule {}
