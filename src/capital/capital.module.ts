import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from '../audit/audit.module';
import { BinanceModule } from '../binance/binance.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { CapitalService } from './capital.service';

@Module({
  imports: [ConfigModule, DrizzleModule, BinanceModule, AuditModule],
  providers: [CapitalService],
  exports: [CapitalService],
})
export class CapitalModule {}
