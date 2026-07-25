import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from '../audit/audit.module';
import { OrderModule } from '../order/order.module';
import { MomentumAutoTradeService } from './momentum-auto-trade.service';

@Module({
  imports: [ConfigModule, OrderModule, AuditModule],
  providers: [MomentumAutoTradeService],
  exports: [MomentumAutoTradeService],
})
export class AutoTradeModule {}
