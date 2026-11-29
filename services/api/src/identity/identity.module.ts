import { Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG } from '../tokens.js';
import { KycConnector, SimulatedKycConnector } from './kyc.connector.js';
import { RegistrationService } from './registration.service.js';
import { RegistrationsController } from './registrations.controller.js';

@Module({
  imports: [AccountsModule],
  controllers: [RegistrationsController],
  providers: [
    RegistrationService,
    {
      provide: KycConnector,
      inject: [APP_CONFIG],
      // SIMULATION until a KYC provider exists (DEC-07); throws when APP_ENV=production.
      useFactory: (config: AppConfig) => new SimulatedKycConnector(config),
    },
  ],
})
export class IdentityModule {}
