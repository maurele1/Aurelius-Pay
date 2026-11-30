import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import type { Response } from 'express';
import type { AppConfig } from './config.js';

export const API_PREFIX = 'v1';

/** Shared app setup, used by main.ts and by tests so both run the same configuration. */
export function configureApp(
  app: INestApplication,
  config?: Pick<AppConfig, 'trustProxyHops'>,
): INestApplication {
  const express = app.getHttpAdapter().getInstance() as {
    disable(setting: string): void;
    set(setting: string, value: unknown): void;
    use(fn: (req: unknown, res: Response, next: () => void) => void): void;
  };
  // Do not advertise the server framework.
  express.disable('x-powered-by');
  // The client address (rate limits) comes from the trusted proxies only (finding H-2).
  express.set('trust proxy', config?.trustProxyHops ?? 0);
  // Every answer may carry tokens, balances or personal data: never cached, never sniffed, and
  // the browser keeps to https (finding M-1).
  express.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.setGlobalPrefix(API_PREFIX);
  app.enableShutdownHooks();
  return app;
}

/** Builds a configured application (used by main.ts and by end-to-end tests). */
export async function createApp(config: AppConfig): Promise<INestApplication> {
  return configureApp(
    await NestFactory.create(AppModule.forRoot(config), { logger: ['error', 'warn'] }),
    config,
  );
}
