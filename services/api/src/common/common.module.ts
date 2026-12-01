import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service.js';
import { FeatureFlagsService } from './feature-flags.service.js';
import { IdempotencyService } from './idempotency.service.js';
import { RateLimitService } from './rate-limit.service.js';

@Global()
@Module({
  providers: [AuditService, FeatureFlagsService, IdempotencyService, RateLimitService],
  exports: [AuditService, FeatureFlagsService, IdempotencyService, RateLimitService],
})
export class CommonModule {}
