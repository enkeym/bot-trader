import { Module } from '@nestjs/common';
import { MexcPublicService } from './mexc-public.service';
import { MexcFuturesService } from './mexc-futures.service';

@Module({
  providers: [MexcPublicService, MexcFuturesService],
  exports: [MexcPublicService, MexcFuturesService],
})
export class MexcModule {}
