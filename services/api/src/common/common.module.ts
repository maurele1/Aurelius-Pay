import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service.js';
import { IdempotencyService } from './idempotency.service.js';
import { RateLimitService } from './rate-limit.service.js';

@Global()
@Module({
  providers: [AuditService, IdempotencyService, RateLimitService],
  exports: [AuditService, IdempotencyService, RateLimitService],
})
export class CommonModule {}
