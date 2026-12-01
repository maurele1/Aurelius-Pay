import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { PaymentRequestsController } from './payment-requests.controller.js';
import { PaymentRequestsService } from './payment-requests.service.js';

/** Payment requests of the AP card (ADR-0019); paid through the payments module. */
@Module({
  imports: [AccessModule],
  controllers: [PaymentRequestsController],
  providers: [PaymentRequestsService],
})
export class PaymentRequestsModule {}
