import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BybitModule } from '../bybit/bybit.module';
import { RegimeService } from './regime.service';
import { SymbolScannerService } from './symbol-scanner.service';
import { TaService } from './ta.service';

@Module({
  imports: [ConfigModule, BybitModule],
  providers: [TaService, RegimeService, SymbolScannerService],
  exports: [TaService, RegimeService, SymbolScannerService],
})
export class StrategyModule {}
