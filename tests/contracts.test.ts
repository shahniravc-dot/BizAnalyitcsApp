import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { parseDocument } from 'yaml';
import { describe, it, expect } from 'vitest';
import { storeSchema, canManageStores, verticalIds } from '../packages/contracts/src/index.js';
describe('Store onboarding validation', () => {
  it('requires valid timezone, currency and vertical identifiers', () => {
    const good = {
      name: 'Art Studio',
      vertical: 'home-art',
      timezone: 'America/Los_Angeles',
      currency: 'USD',
    };
    expect(storeSchema.safeParse(good).success).toBe(true);
    for (const change of [
      { timezone: 'Mars/Studio' },
      { currency: 'ZZZ' },
      { vertical: 'unknown' },
      { name: ' ' },
    ])
      expect(storeSchema.safeParse({ ...good, ...change }).success).toBe(false);
  });
  it('restricts store administration to owner/admin roles', () => {
    expect(canManageStores('owner')).toBe(true);
    expect(canManageStores('admin')).toBe(true);
    expect(canManageStores('analyst')).toBe(false);
    expect(canManageStores('read-only')).toBe(false);
  });
  it('defines schemas and seed examples for every supported vertical', async () => {
    const registry = JSON.parse(await readFile('packages/verticals/registry.json', 'utf8')) as {
      id: string;
      schema: { additionalProperties: boolean };
      example: object;
    }[];
    expect(registry.map((v) => v.id)).toEqual([...verticalIds]);
    for (const v of registry) {
      expect(v.schema.additionalProperties).toBe(false);
      expect(Object.keys(v.example).length).toBeGreaterThan(0);
    }
  });
  it('validates the sample extension values and rejects unknown/mistyped attributes', async () => {
    const require = createRequire(import.meta.url);
    const Ajv = require('ajv/dist/2020').default;
    const ajv = new Ajv({ strict: true });
    require('ajv-formats')(ajv);
    ajv.addKeyword('x-pii');
    const registry = JSON.parse(await readFile('packages/verticals/registry.json', 'utf8'));
    for (const vertical of registry) {
      const validate = ajv.compile(vertical.schema);
      expect(validate(vertical.example), vertical.id).toBe(true);
      expect(validate({ ...vertical.example, unknown_field: 'not supported' }), vertical.id).toBe(
        false,
      );
    }
    expect(ajv.compile(registry[0].schema)({ artist: 123 })).toBe(false);
  });
  it('parses Compose and CI manifests and only binds infrastructure to loopback', async () => {
    const compose = parseDocument(await readFile('infra/compose/compose.yaml', 'utf8'));
    expect(compose.errors).toEqual([]);
    const services = compose.toJS().services;
    for (const service of Object.values(services) as { ports: string[]; healthcheck: object }[]) {
      expect(service.ports.every((p) => p.startsWith('127.0.0.1:'))).toBe(true);
      expect(service.healthcheck).toBeDefined();
    }
    expect(parseDocument(await readFile('.github/workflows/ci.yml', 'utf8')).errors).toEqual([]);
  });
});
