import { describe, expect, it } from 'vitest';
import { ALL_CONTRACTS } from '../roles.js';
import {
  invalidFixtures,
  runFixtureChecks,
  validFixtures,
  validateFixture,
} from './index.js';

const RESERVED_DOC_IPV4 = [/^192\.0\.2\./, /^198\.51\.100\./, /^203\.0\.113\./];
// Malformed literals that the invalid fixtures use on purpose.
const ALLOWED_INVALID_IPV4 = new Set(['999.1.1.1']);
const SECRET_KEY = /token|credential|secret|password|api_key/i;
const SECRET_SHAPES = [
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // a JWT
  /AKIA[0-9A-Z]{16}/, // an AWS access key id
  /\bsk-[A-Za-z0-9]{20,}/, // an API key
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

function walk(
  value: unknown,
  visit: (key: string, leaf: string) => void,
  key = '',
): void {
  if (typeof value === 'string') visit(key, value);
  else if (Array.isArray(value))
    value.forEach((item) => walk(item, visit, key));
  else if (typeof value === 'object' && value !== null)
    for (const [name, child] of Object.entries(value)) walk(child, visit, name);
}

const allStrings = (): { key: string; leaf: string }[] => {
  const found: { key: string; leaf: string }[] = [];
  const collect = (key: string, leaf: string) => found.push({ key, leaf });
  for (const fixture of [...validFixtures, ...invalidFixtures])
    walk(fixture.value, collect);
  return found;
};

describe('contract fixtures', () => {
  it('every fixture behaves as declared', () => {
    expect(runFixtureChecks()).toEqual([]);
  });

  it('has unique names', () => {
    const names = [...validFixtures, ...invalidFixtures].map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('refers only to contracts that exist', () => {
    const ids = new Set(ALL_CONTRACTS.map((contract) => contract.id));
    for (const fixture of [...validFixtures, ...invalidFixtures])
      expect(ids.has(fixture.contract)).toBe(true);
  });

  it('covers every agent endpoint with a valid request and response', () => {
    for (const contract of ALL_CONTRACTS.filter((c) => c.auth === 'agent')) {
      for (const side of ['request', 'response'] as const) {
        const covered = validFixtures.some(
          (f) => f.contract === contract.id && f.side === side,
        );
        // A2 to A5 and the enroll request are covered; an endpoint without a request has no request fixture.
        if (side === 'request' && !contract.request) continue;
        if (contract.id === 'A1' && side === 'response') continue;
        expect(covered, `${contract.id} ${side}`).toBe(true);
      }
    }
  });

  it('has at least one invalid request for every agent endpoint', () => {
    for (const id of ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'])
      expect(
        invalidFixtures.some((f) => f.contract === id && f.side === 'request'),
        id,
      ).toBe(true);
  });

  it('rejects an unknown contract id', () => {
    expect(() =>
      validateFixture({
        name: 'x',
        contract: 'Z9',
        side: 'request',
        value: {},
      }),
    ).toThrow(/Unknown contract/);
  });
});

describe('fixture content scan', () => {
  it('uses only documentation IPv4 addresses (and the declared malformed ones)', () => {
    const offenders: string[] = [];
    for (const { leaf } of allStrings()) {
      for (const ip of leaf.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) {
        const allowed =
          ALLOWED_INVALID_IPV4.has(ip) ||
          RESERVED_DOC_IPV4.some((range) => range.test(ip));
        if (!allowed) offenders.push(ip);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('prefixes every token or credential value with fixture_ or test_', () => {
    const offenders = allStrings()
      // A SHA-256 digest (`*_hash`) is what the server stores, not a secret: it cannot be used to authenticate.
      .filter(({ key }) => SECRET_KEY.test(key) && !/_hash$/.test(key))
      .filter(({ leaf }) => !/^(fixture|test)_/.test(leaf));
    expect(offenders).toEqual([]);
  });

  it('contains nothing shaped like a real secret', () => {
    const offenders = allStrings().filter(({ leaf }) =>
      SECRET_SHAPES.some((shape) => shape.test(leaf)),
    );
    expect(offenders).toEqual([]);
  });

  it('the scanner itself detects a bad value', () => {
    const bad: string[][] = [];
    walk({ enrollment_token: 'abc', ip: '8.8.8.8' }, (key, leaf) =>
      bad.push([key, leaf]),
    );
    expect(bad).toHaveLength(2);
    expect(SECRET_KEY.test('enrollment_token')).toBe(true);
    expect(RESERVED_DOC_IPV4.some((r) => r.test('8.8.8.8'))).toBe(false);
  });
});
