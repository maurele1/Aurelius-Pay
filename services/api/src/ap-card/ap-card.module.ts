import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { ApCardController } from './ap-card.controller.js';
import { ApCardService } from './ap-card.service.js';

/** The AP card (ADR-0018): an entry point over the existing accounts and payments. */
@Module({
  imports: [AccessModule],
  controllers: [ApCardController],
  providers: [ApCardService],
})
export class ApCardModule {}
