import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { configureApp } from '../src/app.js';
import { AppModule } from '../src/app.module.js';
import { loadConfig } from '../src/config.js';

interface OpenApiDoc {
  paths: Record<string, unknown>;
  components: {
    schemas: Record<string, { required: string[]; properties: Record<string, unknown> }>;
  };
}

const openapiPath = fileURLToPath(
  new URL('../../../packages/contracts/openapi.yaml', import.meta.url),
);

describe('GET /v1/health', () => {
  let app: INestApplication;
  const server = (): Server => app.getHttpServer() as Server;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule.forRoot(
          loadConfig({
            APP_ENV: 'test',
            PORT: '1',
            PIN_PEPPER: Buffer.alloc(32).toString('base64'),
            PAYMENT_LINK_KEY: Buffer.alloc(32, 1).toString('base64'),
          }),
        ),
      ],
    }).compile();
    app = configureApp(moduleRef.createNestApplication());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns ok with environment and ISO time', async () => {
    const res = await request(server()).get('/v1/health').expect(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      service: 'aurelius-pay-api',
      environment: 'test',
    });
    const { time } = res.body as { time: string };
    expect(new Date(time).toISOString()).toBe(time);
  });

  it('adds a correlation id to every response', async () => {
    const res = await request(server()).get('/v1/health').expect(200);
    expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('echoes a safe caller correlation id and replaces an unsafe one', async () => {
    const safe = await request(server())
      .get('/v1/health')
      .set('X-Correlation-Id', 'support-ticket-1234');
    expect(safe.headers['x-correlation-id']).toBe('support-ticket-1234');

    const unsafe = await request(server())
      .get('/v1/health')
      .set('X-Correlation-Id', '<script>alert(1)</script>');
    expect(unsafe.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('does not advertise the framework', async () => {
    const res = await request(server()).get('/v1/health').expect(200);
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('is only served under /v1', async () => {
    await request(server()).get('/health').expect(404);
  });

  it('matches the OpenAPI contract in packages/contracts', async () => {
    const doc = parse(readFileSync(openapiPath, 'utf8')) as OpenApiDoc;
    expect(doc.paths).toHaveProperty('/v1/health');
    const schema = doc.components.schemas['HealthResponse'];
    expect(schema).toBeDefined();

    const res = await request(server()).get('/v1/health').expect(200);
    const body = res.body as Record<string, unknown>;
    for (const key of schema!.required) expect(body).toHaveProperty(key);
    expect(Object.keys(body).sort()).toEqual(Object.keys(schema!.properties).sort());
  });
});
