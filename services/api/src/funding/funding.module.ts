import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { FundingController } from './funding.controller.js';
import { FundingMethodsService } from './funding-methods.service.js';
import { InboundTransfersController, InboundTransfersOpsController } from './inbound.controller.js';
import { InboundTransfersService } from './inbound.service.js';
import { TopupsController } from './topups.controller.js';
import { TopupsService } from './topups.service.js';

/** Funding an account from outside: mobile money, cards, transfer partners (ADR-0028). */
@Module({
  imports: [AccessModule, LedgerModule, PaymentsModule],
  controllers: [
    FundingController,
    TopupsController,
    InboundTransfersController,
    InboundTransfersOpsController,
  ],
  providers: [FundingMethodsService, TopupsService, InboundTransfersService],
  exports: [FundingMethodsService],
})
export class FundingModule {}
