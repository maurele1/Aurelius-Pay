import { Module } from '@nestjs/common';
import { FundingController } from './funding.controller.js';
import { FundingMethodsService } from './funding-methods.service.js';

/** Funding an account from outside: mobile money, cards, transfer partners (ADR-0028). */
@Module({
  controllers: [FundingController],
  providers: [FundingMethodsService],
  exports: [FundingMethodsService],
})
export class FundingModule {}
