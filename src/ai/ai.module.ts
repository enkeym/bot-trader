import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DeepSeekService } from './deepseek.service';

@Module({
  imports: [ConfigModule],
  providers: [DeepSeekService],
  exports: [DeepSeekService],
})
export class AiModule {}
