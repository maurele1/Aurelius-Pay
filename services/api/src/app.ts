import type { INestApplication } from '@nestjs/common';

export const API_PREFIX = 'v1';

/** Shared app setup, used by main.ts and by tests so both run the same configuration. */
export function configureApp(app: INestApplication): INestApplication {
  // Do not advertise the server framework.
  (app.getHttpAdapter().getInstance() as { disable(setting: string): void }).disable(
    'x-powered-by',
  );
  app.setGlobalPrefix(API_PREFIX);
  app.enableShutdownHooks();
  return app;
}
