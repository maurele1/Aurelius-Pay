import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ERROR_STATUS } from '../../../services/api/src/common/api-error.js';
import { useApi } from './harness.js';

const { ctx } = useApi();

interface OpenApi {
  paths: Record<string, Record<string, unknown>>;
  components: {
    schemas: { Error: { properties: { error: { properties: { code: { enum: string[] } } } } } };
  };
}

const doc = parse(
  readFileSync(
    fileURLToPath(new URL('../../../packages/contracts/openapi.yaml', import.meta.url)),
    'utf8',
  ),
) as OpenApi;

function documentedRoutes(): string[] {
  return Object.entries(doc.paths)
    .flatMap(([path, ops]) =>
      Object.keys(ops).map((m) => `${m.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ':$1')}`),
    )
    .sort();
}

function implementedRoutes(): string[] {
  const express = ctx.app.getHttpAdapter().getInstance() as {
    router: { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> };
  };
  return (
    express.router.stack
      // Skip the bare "/v1" prefix route that the framework registers for every HTTP method.
      .filter((l) => l.route && l.route.path !== '/v1')
      .flatMap((l) =>
        Object.keys(l.route!.methods).map((m) => `${m.toUpperCase()} ${l.route!.path}`),
      )
      .sort()
  );
}

describe('OpenAPI contract (packages/contracts)', () => {
  it('documents exactly the routes the API serves', () => {
    expect(implementedRoutes()).toEqual(documentedRoutes());
  });

  it('lists every error code the API can return', () => {
    expect(doc.components.schemas.Error.properties.error.properties.code.enum.sort()).toEqual(
      Object.keys(ERROR_STATUS).sort(),
    );
  });
});
