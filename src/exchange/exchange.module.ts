import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BinanceModule } from '../binance/binance.module';
import { BybitSpotService } from './bybit-spot.service';
import { EXCHANGE_ADAPTER } from './exchange.adapter';
import { MarketDataAggregator } from './market-data.aggregator';

@Module({
  imports: [ConfigModule, BinanceModule],
  providers: [
    BybitSpotService,
    { provide: EXCHANGE_ADAPTER, useExisting: BybitSpotService },
    MarketDataAggregator,
  ],
  exports: [BybitSpotService, EXCHANGE_ADAPTER, MarketDataAggregator],
})
export class ExchangeModule {}
