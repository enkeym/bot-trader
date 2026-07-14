import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiModule } from '../ai/ai.module';
import { AuditModule } from '../audit/audit.module';
import { OrderModule } from '../order/order.module';
import { RiskModule } from '../risk/risk.module';
import { AutoTradeService } from './auto-trade.service';

@Module({
  imports: [ConfigModule, OrderModule, AuditModule, RiskModule, AiModule],
  providers: [AutoTradeService],
  exports: [AutoTradeService],
})
export class AutoTradeModule {}
