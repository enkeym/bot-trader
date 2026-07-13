import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from '../audit/audit.module';
import { BybitModule } from '../bybit/bybit.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { CapitalService } from './capital.service';

@Module({
  imports: [ConfigModule, DrizzleModule, BybitModule, AuditModule],
  providers: [CapitalService],
  exports: [CapitalService],
})
export class CapitalModule {}
