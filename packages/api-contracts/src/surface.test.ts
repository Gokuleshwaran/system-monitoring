import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ALL_CONTRACTS } from './roles.js';
import {
  compareSurfaces,
  contractSurface,
  flattenSchema,
  type ContractSurface,
  type SurfaceSnapshot,
} from './surface.js';

const endpoint = (
  overrides: Partial<ContractSurface> = {},
): ContractSurface => ({
  id: 'X1',
  method: 'POST',
  path: '/api/v1/x',
  auth: 'session',
  roles: ['admin', 'viewer'],
  request: {
    name: { type: 'string', required: true },
    note: { type: 'string', required: false },
  },
  response: { ok: { type: 'boolean', required: true } },
  ...overrides,
});
const snapshot = (...contracts: ContractSurface[]): SurfaceSnapshot => ({
  api_base_path: '/api/v1',
  contracts,
});
const diff = (before: ContractSurface, after: ContractSurface) =>
  compareSurfaces(snapshot(before), snapshot(after));

describe('contractSurface', () => {
  it('describes every contract once, with its roles sorted', () => {
    const surface = contractSurface();
    expect(surface.api_base_path).toBe('/api/v1');
    expect(surface.contracts.map((c) => c.id)).toEqual(
      ALL_CONTRACTS.map((c) => c.id),
    );
    for (const contract of surface.contracts)
      expect([...contract.roles]).toEqual([...contract.roles].sort());
  });

  it('records field types and whether a field is required', () => {
    const a3 = contractSurface().contracts.find((c) => c.id === 'A3');
    expect(a3?.request?.['batch_id']).toEqual({
      type: 'string',
      required: true,
    });
    expect(a3?.request?.['fast[]']).toBeDefined();
  });

  it('is plain JSON data (survives a round trip)', () => {
    const surface = contractSurface();
    expect(JSON.parse(JSON.stringify(surface))).toEqual(surface);
  });

  it('is identical to itself, so the committed baseline can pass', () => {
    const surface = contractSurface();
    expect(compareSurfaces(surface, surface)).toEqual({
      breaking: [],
      additive: [],
    });
  });
});

describe('flattenSchema', () => {
  it('flattens nested objects, arrays and unions', () => {
    const schema = z.toJSONSchema(
      z.object({
        a: z.object({ b: z.number() }),
        list: z.array(z.object({ c: z.string().optional() })),
        u: z.union([z.object({ x: z.string() }), z.object({ y: z.string() })]),
      }),
    ) as Parameters<typeof flattenSchema>[0];
    const flat = flattenSchema(schema);
    expect(flat['a.b']).toEqual({ type: 'number', required: true });
    expect(flat['list[].c']).toEqual({ type: 'string', required: false });
    // A field present in only one branch of a union is not always present.
    expect(flat['u.x']?.required).toBe(false);
    expect(flat['u.y']?.required).toBe(false);
  });
});

describe('flattenSchema details', () => {
  it('records the member types of a nullable field, so a change inside it is visible', () => {
    const type = (schema: z.ZodType) =>
      flattenSchema(
        z.toJSONSchema(z.object({ v: schema })) as Parameters<
          typeof flattenSchema
        >[0],
      )['v']?.type;
    expect(type(z.string().nullable())).toBe('null|string');
    expect(type(z.number().nullable())).toBe('null|number');
  });

  it('a field under an optional parent is not required', () => {
    const flat = flattenSchema(
      z.toJSONSchema(
        z.object({ system: z.object({ kernel: z.string() }).optional() }),
      ) as Parameters<typeof flattenSchema>[0],
    );
    expect(flat['system']?.required).toBe(false);
    expect(flat['system.kernel']?.required).toBe(false);
  });
});

describe('compareSurfaces', () => {
  it('flags a removed or renamed field as breaking', () => {
    const renamed = endpoint({
      request: {
        title: { type: 'string', required: true },
        note: { type: 'string', required: false },
      },
    });
    const result = diff(endpoint(), renamed);
    expect(result.breaking.join('\n')).toContain(
      'field "name" was removed or renamed',
    );
  });

  it('flags a changed type as breaking', () => {
    const result = diff(
      endpoint(),
      endpoint({ response: { ok: { type: 'string', required: true } } }),
    );
    expect(result.breaking.join('\n')).toContain(
      'changed type from boolean to string',
    );
  });

  it('flags an optional request field that became required', () => {
    const result = diff(
      endpoint(),
      endpoint({
        request: {
          name: { type: 'string', required: true },
          note: { type: 'string', required: true },
        },
      }),
    );
    expect(result.breaking.join('\n')).toContain('"note" became required');
  });

  it('flags a new required request field as breaking, a new optional one as additive', () => {
    const required = diff(
      endpoint(),
      endpoint({
        request: {
          name: { type: 'string', required: true },
          note: { type: 'string', required: false },
          extra: { type: 'string', required: true },
        },
      }),
    );
    expect(required.breaking.join('\n')).toContain(
      'new required field "extra"',
    );
    const optional = diff(
      endpoint(),
      endpoint({
        request: {
          name: { type: 'string', required: true },
          note: { type: 'string', required: false },
          extra: { type: 'string', required: false },
        },
      }),
    );
    expect(optional.breaking).toEqual([]);
    expect(optional.additive.join('\n')).toContain('new field "extra"');
  });

  it('flags a response field that is no longer always present', () => {
    const result = diff(
      endpoint(),
      endpoint({ response: { ok: { type: 'boolean', required: false } } }),
    );
    expect(result.breaking.join('\n')).toContain('no longer always present');
  });

  it('flags a removed endpoint, and a changed method, path or auth', () => {
    expect(compareSurfaces(snapshot(endpoint()), snapshot()).breaking).toEqual([
      'X1: endpoint was removed',
    ]);
    const changed = diff(
      endpoint(),
      endpoint({ method: 'PUT', path: '/api/v1/y', auth: 'agent' }),
    );
    expect(changed.breaking).toHaveLength(3);
  });

  it('flags a lost role as breaking and a gained role as additive', () => {
    const lost = diff(endpoint(), endpoint({ roles: ['admin'] }));
    expect(lost.breaking.join('\n')).toContain('role "viewer" lost access');
    const gained = diff(endpoint({ roles: ['admin'] }), endpoint());
    expect(gained.breaking).toEqual([]);
    expect(gained.additive.join('\n')).toContain('role "viewer" gained access');
  });

  it('treats a new endpoint as additive', () => {
    const result = compareSurfaces(
      snapshot(endpoint()),
      snapshot(endpoint(), endpoint({ id: 'X2' })),
    );
    expect(result.breaking).toEqual([]);
    expect(result.additive).toEqual(['X2: new endpoint POST /api/v1/x']);
  });
});
