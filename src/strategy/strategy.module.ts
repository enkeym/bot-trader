import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ExchangeModule } from '../exchange/exchange.module';
import { RegimeService } from './regime.service';
import { TaService } from './ta.service';

@Module({
  imports: [ConfigModule, ExchangeModule],
  providers: [TaService, RegimeService],
  exports: [TaService, RegimeService],
})
export class StrategyModule {}
