import { Module } from '@nestjs/common';
import type { AppConfig } from '../config.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { APP_CONFIG } from '../tokens.js';
import { BillerConnector, SimulatedBillerConnector } from './biller.connector.js';
import { InvoicesController } from './invoices.controller.js';
import { InvoicesService } from './invoices.service.js';

@Module({
  imports: [OrganizationsModule],
  controllers: [InvoicesController],
  providers: [
    InvoicesService,
    {
      provide: BillerConnector,
      inject: [APP_CONFIG],
      // SIMULATION until real billers are contracted (lot L06); throws when APP_ENV=production.
      useFactory: (config: AppConfig) => new SimulatedBillerConnector(config),
    },
  ],
})
export class InvoicesModule {}
