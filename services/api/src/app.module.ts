import {
  type DynamicModule,
  type MiddlewareConsumer,
  Module,
  type NestModule,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AccessModule } from './access/access.module.js';
import { ApCardModule } from './ap-card/ap-card.module.js';
import { PaymentRequestsModule } from './payment-requests/payment-requests.module.js';
import { ProximityModule } from './proximity/proximity.module.js';
import { SupportModule } from './support/support.module.js';
import { AgentsModule } from './agents/agents.module.js';
import { AccountsModule } from './accounts/accounts.module.js';
import { CommonModule } from './common/common.module.js';
import { ErrorFilter } from './common/error.filter.js';
import type { AppConfig } from './config.js';
import { ConfigModule } from './config.module.js';
import { CorrelationIdMiddleware } from './correlation-id.middleware.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthController } from './health/health.controller.js';
import { IdentityModule } from './identity/identity.module.js';
import { InvoicesModule } from './invoices/invoices.module.js';
import { RefundsModule } from './refunds/refunds.module.js';
import { LedgerModule } from './ledger/ledger.module.js';
import { OrganizationsModule } from './organizations/organizations.module.js';
import { PrivacyModule } from './privacy/privacy.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { PayrollModule } from './payroll/payroll.module.js';
import { GroupsModule } from './groups/groups.module.js';
import { FundingModule } from './funding/funding.module.js';
import { OperationsModule } from './operations/operations.module.js';

@Module({})
export class AppModule implements NestModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        DatabaseModule,
        CommonModule,
        LedgerModule,
        AccountsModule,
        AccessModule,
        IdentityModule,
        PaymentsModule,
        OrganizationsModule,
        InvoicesModule,
        RefundsModule,
        AgentsModule,
        PayrollModule,
        GroupsModule,
        OperationsModule,
        PrivacyModule,
        ApCardModule,
        PaymentRequestsModule,
        ProximityModule,
        SupportModule,
        FundingModule,
      ],
      controllers: [HealthController],
      providers: [{ provide: APP_FILTER, useClass: ErrorFilter }],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationIdMiddleware).forRoutes('*path');
  }
}
