import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BinanceModule } from '../binance/binance.module';
import { CapitalModule } from '../capital/capital.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { RiskService } from './risk.service';

@Module({
  imports: [ConfigModule, DrizzleModule, BinanceModule, CapitalModule],
  providers: [RiskService],
  exports: [RiskService],
})
export class RiskModule {}
