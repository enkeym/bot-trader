import { Module } from '@nestjs/common';
import { BybitSpotService } from './bybit-spot.service';
import { BybitPublicService } from './bybit-public.service';

@Module({
  providers: [BybitSpotService, BybitPublicService],
  exports: [BybitSpotService, BybitPublicService],
})
export class BybitModule {}
