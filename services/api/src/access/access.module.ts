import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AccountsModule } from '../accounts/accounts.module.js';
import { AccessGuard } from './access.guard.js';
import { AuthController } from './auth.controller.js';
import { BackupCodesService } from './backup-codes.service.js';
import { DeviceLinksController } from './device-links.controller.js';
import { DeviceLinksService } from './device-links.service.js';
import { DevicesController } from './devices.controller.js';
import { DevicesService } from './devices.service.js';
import { PinService } from './pin.service.js';
import { RecoveryController } from './recovery.controller.js';
import { RecoveryService } from './recovery.service.js';
import { SecurityController } from './security.controller.js';
import { SessionService } from './session.service.js';
import { WebAuthnService } from './webauthn.service.js';

@Module({
  imports: [AccountsModule],
  controllers: [
    AuthController,
    DeviceLinksController,
    DevicesController,
    SecurityController,
    RecoveryController,
  ],
  providers: [
    { provide: APP_GUARD, useClass: AccessGuard },
    SessionService,
    WebAuthnService,
    PinService,
    BackupCodesService,
    RecoveryService,
    DevicesService,
    DeviceLinksService,
  ],
  exports: [PinService, SessionService],
})
export class AccessModule {}
