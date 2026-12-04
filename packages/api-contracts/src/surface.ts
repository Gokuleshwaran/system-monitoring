// The public surface of every contract, as plain data, and the rule that decides whether a change to it is
// breaking (story E3-11, docs/api/contracts.md section 9). Used by `pnpm check:contracts` in CI, which
// compares the current surface with the committed baseline `contract-baseline.json`.
//
// Not exported from the package entry point: it is development tooling, reached by file path from the script.
import { API_BASE_PATH } from '@smd/shared-types';
import { z } from 'zod';
import { ALL_CONTRACTS } from './roles.js';

export interface PropertyInfo {
  readonly type: string;
  readonly required: boolean;
}
export type PropertyMap = Record<string, PropertyInfo>;

export interface ContractSurface {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly auth: string;
  readonly roles: readonly string[];
  readonly request?: PropertyMap;
  readonly response?: PropertyMap;
}

export interface SurfaceSnapshot {
  readonly api_base_path: string;
  readonly contracts: readonly ContractSurface[];
}

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  enum?: unknown[];
  const?: unknown;
};

function typeOf(schema: JsonSchema): string {
  if (schema.const !== undefined)
    return `const:${JSON.stringify(schema.const)}`;
  if (schema.enum) return `enum:${schema.enum.map(String).sort().join('|')}`;
  if (Array.isArray(schema.type)) return [...schema.type].sort().join('|');
  if (schema.type) return schema.type;
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) {
    // The member types, so a change inside a nullable or union field (string|null to number|null) is seen.
    return [...new Set(variants.map(typeOf))].sort().join('|');
  }
  return 'any';
}

/**
 * Flattens a JSON Schema into `path -> { type, required }`. Array items use `[]`; union branches are merged.
 * A field counts as required only when every parent on its path is required too (`parentRequired`).
 */
export function flattenSchema(
  schema: JsonSchema,
  prefix = '',
  parentRequired = true,
): PropertyMap {
  const result: PropertyMap = {};
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) {
    const merged = variants.map((variant) =>
      flattenSchema(variant, prefix, parentRequired),
    );
    const keys = new Set(merged.flatMap((map) => Object.keys(map)));
    for (const key of keys) {
      const present = merged.filter((map) => key in map);
      const types = [
        ...new Set(present.map((map) => map[key]?.type ?? 'any')),
      ].sort();
      result[key] = {
        type: types.join('|'),
        required:
          present.length === merged.length &&
          present.every((map) => map[key]?.required),
      };
    }
    return result;
  }
  if (schema.items) {
    const itemPath = `${prefix}[]`;
    result[itemPath] = { type: typeOf(schema.items), required: parentRequired };
    Object.assign(
      result,
      flattenSchema(schema.items, itemPath, parentRequired),
    );
  }
  if (schema.properties) {
    const required = new Set(schema.required ?? []);
    for (const [name, child] of Object.entries(schema.properties)) {
      const path = prefix === '' ? name : `${prefix}.${name}`;
      const isRequired = parentRequired && required.has(name);
      result[path] = { type: typeOf(child), required: isRequired };
      Object.assign(result, flattenSchema(child, path, isRequired));
    }
  }
  return result;
}

function describeSchema(
  schema: z.ZodType,
  io: 'input' | 'output',
): PropertyMap {
  const json = z.toJSONSchema(schema, {
    io,
    unrepresentable: 'any',
  }) as JsonSchema;
  return flattenSchema(json);
}

export function contractSurface(): SurfaceSnapshot {
  return {
    api_base_path: API_BASE_PATH,
    contracts: ALL_CONTRACTS.map((contract) => ({
      id: contract.id,
      method: contract.method,
      path: contract.path,
      auth: contract.auth,
      roles: [...contract.roles].sort(),
      ...(contract.request
        ? { request: describeSchema(contract.request, 'input') }
        : {}),
      response: describeSchema(contract.response, 'output'),
    })),
  };
}

export interface SurfaceDiff {
  /** Changes that can break an existing client or server. */
  readonly breaking: string[];
  /** Compatible changes (new endpoints, new optional fields, new roles). */
  readonly additive: string[];
}

function compareProperties(
  id: string,
  side: 'request' | 'response',
  before: PropertyMap | undefined,
  after: PropertyMap | undefined,
  diff: SurfaceDiff,
): void {
  const baseline = before ?? {};
  const current = after ?? {};
  for (const [path, info] of Object.entries(baseline)) {
    const now = current[path];
    if (!now) {
      diff.breaking.push(
        `${id} ${side}: field "${path}" was removed or renamed`,
      );
      continue;
    }
    if (now.type !== info.type) {
      diff.breaking.push(
        `${id} ${side}: field "${path}" changed type from ${info.type} to ${now.type}`,
      );
    }
    if (side === 'request' && !info.required && now.required) {
      diff.breaking.push(`${id} request: field "${path}" became required`);
    }
    if (side === 'response' && info.required && !now.required) {
      diff.breaking.push(
        `${id} response: field "${path}" is no longer always present`,
      );
    }
  }
  for (const [path, info] of Object.entries(current)) {
    if (path in baseline) continue;
    if (side === 'request' && info.required) {
      diff.breaking.push(`${id} request: new required field "${path}"`);
    } else {
      diff.additive.push(`${id} ${side}: new field "${path}"`);
    }
  }
}

/** Compares the committed baseline with the current surface. */
export function compareSurfaces(
  baseline: SurfaceSnapshot,
  current: SurfaceSnapshot,
): SurfaceDiff {
  const diff: SurfaceDiff = { breaking: [], additive: [] };
  const now = new Map(
    current.contracts.map((contract) => [contract.id, contract]),
  );
  for (const before of baseline.contracts) {
    const after = now.get(before.id);
    if (!after) {
      diff.breaking.push(`${before.id}: endpoint was removed`);
      continue;
    }
    for (const key of ['method', 'path', 'auth'] as const) {
      if (before[key] !== after[key]) {
        diff.breaking.push(
          `${before.id}: ${key} changed from ${before[key]} to ${after[key]}`,
        );
      }
    }
    for (const role of before.roles) {
      if (!after.roles.includes(role))
        diff.breaking.push(`${before.id}: role "${role}" lost access`);
    }
    for (const role of after.roles) {
      if (!before.roles.includes(role))
        diff.additive.push(`${before.id}: role "${role}" gained access`);
    }
    compareProperties(
      before.id,
      'request',
      before.request,
      after.request,
      diff,
    );
    compareProperties(
      before.id,
      'response',
      before.response,
      after.response,
      diff,
    );
    now.delete(before.id);
  }
  for (const added of now.values())
    diff.additive.push(
      `${added.id}: new endpoint ${added.method} ${added.path}`,
    );
  return diff;
}
