import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { ClosureService } from './closure.service.js';
import { DataRightsService } from './data-rights.service.js';
import { PrivacyController } from './privacy.controller.js';

/** Account closure and data rights (ADR-0016). */
@Module({
  imports: [AccessModule],
  controllers: [PrivacyController],
  providers: [ClosureService, DataRightsService],
  exports: [ClosureService, DataRightsService],
})
export class PrivacyModule {}
