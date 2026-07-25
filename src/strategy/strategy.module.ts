import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MexcModule } from '../mexc/mexc.module';
import { CrashFilterService } from './crash-filter.service';
import { MomentumSignalService } from './momentum-signal.service';
import { PortfolioService } from './portfolio.service';
import { RegimeService } from './regime.service';
import { SymbolScannerService } from './symbol-scanner.service';

@Module({
  imports: [ConfigModule, MexcModule],
  providers: [
    RegimeService,
    SymbolScannerService,
    MomentumSignalService,
    PortfolioService,
    CrashFilterService,
  ],
  exports: [
    RegimeService,
    SymbolScannerService,
    MomentumSignalService,
    PortfolioService,
    CrashFilterService,
  ],
})
export class StrategyModule {}
