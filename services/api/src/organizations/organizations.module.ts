import { Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG } from '../tokens.js';
import { KybConnector, SimulatedKybConnector } from './kyb.connector.js';
import { LocationsService } from './locations.service.js';
import { OrganizationsController } from './organizations.controller.js';
import { OrganizationsService } from './organizations.service.js';

@Module({
  imports: [AccountsModule],
  controllers: [OrganizationsController],
  providers: [
    OrganizationsService,
    LocationsService,
    {
      provide: KybConnector,
      inject: [APP_CONFIG],
      // SIMULATION until a KYB provider exists (DEC-07); throws when APP_ENV=production.
      useFactory: (config: AppConfig) => new SimulatedKybConnector(config),
    },
  ],
  exports: [OrganizationsService, LocationsService],
})
export class OrganizationsModule {}
