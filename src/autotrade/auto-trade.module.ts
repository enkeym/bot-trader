import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiModule } from '../ai/ai.module';
import { AuditModule } from '../audit/audit.module';
import { OrderModule } from '../order/order.module';
import { RiskModule } from '../risk/risk.module';
import { AutoTradeService } from './auto-trade.service';
import { MomentumAutoTradeService } from './momentum-auto-trade.service';

@Module({
  imports: [ConfigModule, OrderModule, AuditModule, RiskModule, AiModule],
  providers: [AutoTradeService, MomentumAutoTradeService],
  exports: [AutoTradeService, MomentumAutoTradeService],
})
export class AutoTradeModule {}
