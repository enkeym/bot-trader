import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ExchangeModule } from '../exchange/exchange.module';
import { PairScannerService } from './pair-scanner.service';

@Module({
  imports: [ConfigModule, ExchangeModule],
  providers: [PairScannerService],
  exports: [PairScannerService],
})
export class PairScannerModule {}
