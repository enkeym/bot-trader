import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AutoTradeModule } from '../autotrade/auto-trade.module';
import { CapitalModule } from '../capital/capital.module';
import { OrderModule } from '../order/order.module';
import { DiagnosticsService } from './diagnostics.service';

/**
 * Самопроверка бота. Модуль только читает состояние (`AutoTradeModule` нужен
 * ради минимального рабочего банка, `OrderModule` — ради выгрузки), поэтому его
 * можно импортировать откуда угодно, не рискуя побочными эффектами.
 */
@Module({
  imports: [ConfigModule, AutoTradeModule, CapitalModule, OrderModule],
  providers: [DiagnosticsService],
  exports: [DiagnosticsService],
})
export class DiagnosticsModule {}
