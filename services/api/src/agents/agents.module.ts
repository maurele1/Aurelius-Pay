import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import type { AppConfig } from '../config.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { PayrollModule } from '../payroll/payroll.module.js';
import { APP_CONFIG } from '../tokens.js';
import { AgentsController } from './agents.controller.js';
import { AgentsService } from './agents.service.js';
import { DepositsService } from './deposits.service.js';
import { DisputesService } from './disputes.service.js';
import { AgentLicenceConnector, SimulatedAgentLicenceConnector } from './licence.connector.js';
import { LiquidityService } from './liquidity.service.js';
import { TillsService } from './tills.service.js';
import { WithdrawalsService } from './withdrawals.service.js';

@Module({
  imports: [OrganizationsModule, PaymentsModule, AccessModule, LedgerModule, PayrollModule],
  controllers: [AgentsController],
  providers: [
    AgentsService,
    TillsService,
    LiquidityService,
    DepositsService,
    WithdrawalsService,
    DisputesService,
    {
      provide: AgentLicenceConnector,
      inject: [APP_CONFIG],
      // SIMULATION until a regulated partner validates agents; throws when APP_ENV=production.
      useFactory: (config: AppConfig) => new SimulatedAgentLicenceConnector(config),
    },
  ],
})
export class AgentsModule {}
