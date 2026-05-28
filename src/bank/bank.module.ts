import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from '../audit/audit.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { OracleModule } from '../oracle/oracle.module';
import { BankService } from './bank.service';

@Module({
  imports: [ConfigModule, DrizzleModule, OracleModule, AuditModule],
  providers: [BankService],
  exports: [BankService],
})
export class BankModule {}
