import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { OperationsController } from './operations.controller.js';
import { OperationsService } from './operations.service.js';
import { StaffAccessService } from './staff-access.service.js';

@Module({
  imports: [AccessModule],
  controllers: [OperationsController],
  providers: [OperationsService, StaffAccessService],
  exports: [StaffAccessService],
})
export class OperationsModule {}
