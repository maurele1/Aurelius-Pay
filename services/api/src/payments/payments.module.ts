import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { ActivityService } from './activity.service.js';
import { AuthorizationService } from './authorization.service.js';
import { BeneficiariesService } from './beneficiaries.service.js';
import { CustomerController } from './customer.controller.js';
import { FavoritesService } from './favorites.service.js';
import { PaymentsController } from './payments.controller.js';
import { PaymentsService } from './payments.service.js';
import { PricingService } from './pricing.service.js';

@Module({
  imports: [LedgerModule, AccessModule],
  controllers: [PaymentsController, CustomerController],
  providers: [
    PricingService,
    BeneficiariesService,
    PaymentsService,
    AuthorizationService,
    ActivityService,
    FavoritesService,
  ],
  exports: [PricingService, AuthorizationService, PaymentsService],
})
export class PaymentsModule {}
