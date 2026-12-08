import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AccountsModule } from '../accounts/accounts.module.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { PrivacyModule } from '../privacy/privacy.module.js';
import { CasesController } from './cases.controller.js';
import { AuditViewerService } from './audit-viewer.service.js';
import { CasesService } from './cases.service.js';
import { DashboardService } from './dashboard.service.js';
import { CircuitsController } from './circuits.controller.js';
import { CircuitsService } from './circuits.service.js';
import { CountriesAdminController } from './countries-admin.controller.js';
import { CountriesAdminService } from './countries-admin.service.js';
import { FundingMethodsAdminController } from './funding-methods-admin.controller.js';
import { FundingMethodsAdminService } from './funding-methods-admin.service.js';
import { FinanceController } from './finance.controller.js';
import { FinanceService } from './finance.service.js';
import { OperationsController } from './operations.controller.js';
import { OperationsService } from './operations.service.js';
import { RevenueService } from './revenue.service.js';
import { StaffAccessService } from './staff-access.service.js';

@Module({
  imports: [
    AccessModule,
    AccountsModule,
    LedgerModule,
    OrganizationsModule,
    PaymentsModule,
    PrivacyModule,
  ],
  controllers: [
    OperationsController,
    CasesController,
    FinanceController,
    CircuitsController,
    CountriesAdminController,
    FundingMethodsAdminController,
  ],
  providers: [
    OperationsService,
    CasesService,
    CircuitsService,
    CountriesAdminService,
    FundingMethodsAdminService,
    DashboardService,
    FinanceService,
    AuditViewerService,
    RevenueService,
    StaffAccessService,
  ],
  exports: [StaffAccessService],
})
export class OperationsModule {}
