import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BybitModule } from '../bybit/bybit.module';
import { RegimeService } from './regime.service';
import { SymbolScannerService } from './symbol-scanner.service';

@Module({
  imports: [ConfigModule, BybitModule],
  providers: [RegimeService, SymbolScannerService],
  exports: [RegimeService, SymbolScannerService],
})
export class StrategyModule {}
