import { Controller, Get, Inject } from '@nestjs/common';
import { Access } from '../access/access.decorators.js';
import { NoRateLimit } from '../common/rate-limit.service.js';
import { APP_CONFIG } from '../tokens.js';
import type { AppConfig, AppEnv } from '../config.js';

export interface HealthResponse {
  status: 'ok';
  service: 'aurelius-pay-api';
  environment: AppEnv;
  time: string;
}

/** Liveness check. Database and Redis readiness checks come with the modules that use them. */
@Controller('health')
export class HealthController {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  @Get()
  @Access('public')
  @NoRateLimit()
  getHealth(): HealthResponse {
    return {
      status: 'ok',
      service: 'aurelius-pay-api',
      environment: this.config.appEnv,
      time: new Date().toISOString(),
    };
  }
}
