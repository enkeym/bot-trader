import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiDecisionService } from './ai-decision.service';
import { DeepSeekService } from './deepseek.service';

// DrizzleModule глобальный — DrizzleService доступен без явного импорта.
@Module({
  imports: [ConfigModule],
  providers: [DeepSeekService, AiDecisionService],
  exports: [DeepSeekService, AiDecisionService],
})
export class AiModule {}
