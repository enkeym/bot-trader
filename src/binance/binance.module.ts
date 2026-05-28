import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BinancePublicService } from './binance-public.service';

@Module({
  imports: [ConfigModule],
  providers: [BinancePublicService],
  exports: [BinancePublicService],
})
export class BinanceModule {}
