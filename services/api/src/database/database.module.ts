import { Global, Inject, Module, type OnModuleDestroy } from '@nestjs/common';
import pg from 'pg';
import type { AppConfig } from '../config.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';

/** Creates the pool lazily: no connection is opened until the first query. */
export function createPool(config: Pick<AppConfig, 'databaseUrl' | 'databaseRole'>): pg.Pool {
  return new pg.Pool({
    connectionString: config.databaseUrl,
    // Every session acts as the application role, so the API never has more rights than the grants
    // in database/migrations, even when the login user is more privileged (e.g. local dev).
    options: `-c role=${config.databaseRole}`,
    max: 20,
  });
}

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => createPool(config),
    },
  ],
  exports: [PG_POOL],
})
export class DatabaseModule implements OnModuleDestroy {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
