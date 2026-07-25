import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiModule } from '../ai/ai.module';
import { MexcModule } from '../mexc/mexc.module';
import { CapitalModule } from '../capital/capital.module';
import { MarketModule } from '../market/market.module';
import { RiskModule } from '../risk/risk.module';
import { StrategyModule } from '../strategy/strategy.module';
import { OrderIntentService } from './order-intent.service';
import { RebalanceService } from './rebalance.service';
import { SimulationService } from './simulation.service';
import { SpotPositionService } from './spot-position.service';
import { TradeExportService } from './trade-export.service';

@Module({
  imports: [
    ConfigModule,
    StrategyModule,
    RiskModule,
    MexcModule,
    MarketModule,
    AiModule,
    CapitalModule,
  ],
  providers: [
    OrderIntentService,
    RebalanceService,
    SimulationService,
    SpotPositionService,
    TradeExportService,
  ],
  exports: [
    OrderIntentService,
    RebalanceService,
    SimulationService,
    SpotPositionService,
    TradeExportService,
  ],
})
export class OrderModule {}
