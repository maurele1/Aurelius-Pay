import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { configureApp } from './app.js';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const app = configureApp(await NestFactory.create(AppModule.forRoot(config)), config);
  await app.listen(config.port);
  new Logger('Bootstrap').log(`API listening on port ${config.port} (APP_ENV=${config.appEnv})`);
}

void bootstrap();
