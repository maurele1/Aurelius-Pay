import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { SupportController } from './support.controller.js';
import { SupportService } from './support.service.js';

/** Support cases of the customer (ADR-0023); the support queue is in the operations module. */
@Module({
  imports: [AccessModule],
  controllers: [SupportController],
  providers: [SupportService],
})
export class SupportModule {}
