import { Module } from '@nestjs/common';
import { MexcSpotService } from './mexc-spot.service';
import { MexcPublicService } from './mexc-public.service';

@Module({
  providers: [MexcSpotService, MexcPublicService],
  exports: [MexcSpotService, MexcPublicService],
})
export class MexcModule {}
