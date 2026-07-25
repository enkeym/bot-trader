import { Module } from '@nestjs/common';
import { MexcSpotService } from './mexc-spot.service';
import { MexcPublicService } from './mexc-public.service';
import { MexcFuturesService } from './mexc-futures.service';

@Module({
  providers: [MexcSpotService, MexcPublicService, MexcFuturesService],
  exports: [MexcSpotService, MexcPublicService, MexcFuturesService],
})
export class MexcModule {}
