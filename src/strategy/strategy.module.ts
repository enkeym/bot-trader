import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MexcModule } from '../mexc/mexc.module';
import { RegimeService } from './regime.service';
import { SymbolScannerService } from './symbol-scanner.service';

@Module({
  imports: [ConfigModule, MexcModule],
  providers: [RegimeService, SymbolScannerService],
  exports: [RegimeService, SymbolScannerService],
})
export class StrategyModule {}
