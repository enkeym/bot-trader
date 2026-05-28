import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { RedisModule } from '../redis/redis.module';
import { UsdtRubOracleService } from './usdt-rub.service';

@Module({
  imports: [ConfigModule, RedisModule],
  providers: [UsdtRubOracleService],
  exports: [UsdtRubOracleService],
})
export class OracleModule {}
