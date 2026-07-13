import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BybitModule } from '../bybit/bybit.module';
import { CapitalModule } from '../capital/capital.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { RiskService } from './risk.service';

@Module({
  imports: [ConfigModule, DrizzleModule, BybitModule, CapitalModule],
  providers: [RiskService],
  exports: [RiskService],
})
export class RiskModule {}
