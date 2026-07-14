import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from '../audit/audit.module';
import { MexcModule } from '../mexc/mexc.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { CapitalService } from './capital.service';

@Module({
  imports: [ConfigModule, DrizzleModule, MexcModule, AuditModule],
  providers: [CapitalService],
  exports: [CapitalService],
})
export class CapitalModule {}
