import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiModule } from '../ai/ai.module';
import { AuditModule } from '../audit/audit.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { OracleModule } from '../oracle/oracle.module';
import { OrderModule } from '../order/order.module';
import { PairScannerModule } from '../pair-scanner/pair-scanner.module';
import { RiskModule } from '../risk/risk.module';
import { AutoTradeService } from './auto-trade.service';

@Module({
  imports: [
    ConfigModule,
    DrizzleModule,
    OrderModule,
    AuditModule,
    RiskModule,
    PairScannerModule,
    AiModule,
    OracleModule,
  ],
  providers: [AutoTradeService],
  exports: [AutoTradeService],
})
export class AutoTradeModule {}
