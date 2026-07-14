import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MexcModule } from '../mexc/mexc.module';
import { CapitalModule } from '../capital/capital.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { RiskService } from './risk.service';

@Module({
  imports: [ConfigModule, DrizzleModule, MexcModule, CapitalModule],
  providers: [RiskService],
  exports: [RiskService],
})
export class RiskModule {}
