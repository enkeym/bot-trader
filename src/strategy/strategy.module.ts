import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MexcModule } from '../mexc/mexc.module';
import { CrashFilterService } from './crash-filter.service';
import { MomentumSignalService } from './momentum-signal.service';
import { PortfolioService } from './portfolio.service';

// `ta.service` — набор чистых функций (ema/rsi/atr/adx), а не провайдер: его
// импортируют напрямую там, где нужно (сейчас — только из backtest/research.ts).
@Module({
  imports: [ConfigModule, MexcModule],
  providers: [MomentumSignalService, PortfolioService, CrashFilterService],
  exports: [MomentumSignalService, PortfolioService, CrashFilterService],
})
export class StrategyModule {}
