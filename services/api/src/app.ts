import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import type { AppConfig } from './config.js';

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

/** Builds a configured application (used by main.ts and by end-to-end tests). */
export async function createApp(config: AppConfig): Promise<INestApplication> {
  return configureApp(
    await NestFactory.create(AppModule.forRoot(config), { logger: ['error', 'warn'] }),
  );
}
