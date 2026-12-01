import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { ProximityController } from './proximity.controller.js';
import { ProximityService } from './proximity.service.js';

/** Proximity sessions of the AP card (ADR-0020); paid through the payments module. */
@Module({
  imports: [AccessModule],
  controllers: [ProximityController],
  providers: [ProximityService],
})
export class ProximityModule {}
