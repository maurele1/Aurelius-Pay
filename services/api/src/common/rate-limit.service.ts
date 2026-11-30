import { Inject, Injectable, SetMetadata } from '@nestjs/common';
import type pg from 'pg';
import { PG_POOL } from '../tokens.js';
import { ApiError } from './api-error.js';

/** Marks a public route that is never counted (the health probe of the load balancer). */
export const NO_RATE_LIMIT = 'rate-limit:skip';
export const NoRateLimit = () => SetMetadata(NO_RATE_LIMIT, true);

/**
 * Fixed-window call counting in PostgreSQL (spec ch. 16 "limitation des appels"), shared by every
 * API instance. A bucket names what is counted (an endpoint and a client, or an account number);
 * the call over the limit is refused with RATE_LIMITED and nothing else happens.
 */
@Injectable()
export class RateLimitService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async hit(bucket: string, max: number, windowSeconds: number): Promise<void> {
    const { rows } = await this.pool.query<{ hits: number }>(
      'SELECT app.rate_hit($1, $2) AS hits',
      [bucket.slice(0, 200), windowSeconds],
    );
    if (rows[0]!.hits > max) {
      throw new ApiError('RATE_LIMITED', 'Too many attempts; try again later', {
        retry_after_seconds: windowSeconds,
      });
    }
  }
}
