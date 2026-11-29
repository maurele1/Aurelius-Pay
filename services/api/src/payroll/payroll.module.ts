import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { FundingService } from './funding.service.js';
import { PayrollController } from './payroll.controller.js';
import { PayrollService } from './payroll.service.js';

@Module({
  imports: [OrganizationsModule, PaymentsModule, AccessModule, LedgerModule],
  controllers: [PayrollController],
  providers: [PayrollService, FundingService],
  // The simulated bank's settlement route (agents module) hands funding notices to this service.
  exports: [FundingService],
})
export class PayrollModule {}
