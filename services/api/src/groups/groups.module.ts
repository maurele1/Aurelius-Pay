import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { GroupsController } from './groups.controller.js';
import { GroupsService } from './groups.service.js';

@Module({
  imports: [PaymentsModule, AccessModule],
  controllers: [GroupsController],
  providers: [GroupsService],
})
export class GroupsModule {}
