import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ExchangeModule } from '../exchange/exchange.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { OracleModule } from '../oracle/oracle.module';
import { RiskService } from './risk.service';

@Module({
  imports: [ConfigModule, DrizzleModule, ExchangeModule, OracleModule],
  providers: [RiskService],
  exports: [RiskService],
})
export class RiskModule {}
