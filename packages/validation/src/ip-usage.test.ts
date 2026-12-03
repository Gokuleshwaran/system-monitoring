import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Story E3-3, AC6: the agent, the API and the web app must use the shared IP utility and contain no IP
// parsing of their own. This scans their source for the usual signs of hand-rolled parsing.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const SCANNED_APPS = ['apps/api/src', 'apps/agent/src', 'apps/web/src'];

const SIGNS: Array<[RegExp, string]> = [
  [/\\d\{1,3\}/, 'a regular expression matching 1 to 3 digit groups'],
  [/\[0-9\]\{1,3\}/, 'a regular expression matching 1 to 3 digit groups'],
  [/\\d\+\\\.\\d\+\\\.\\d\+/, 'a dotted-number regular expression'],
  [/\bisIPv4\b|\bisIPv6\b|\bnet\.isIP\b|\bisIP\(/, 'a Node.js isIP check'],
  [
    /\.split\(\s*['"]\.['"]\s*\)\s*\.\s*(?:map|every)\(\s*Number/,
    'splitting an address into octets',
  ],
  [/from\s+['"](?:ipaddr\.js|ip|ip-address)['"]/, 'an IP parsing library'],
];

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.next') {
        yield* sourceFiles(full);
      }
    } else if (/\.(ts|tsx)$/.test(entry.name) && statSync(full).isFile()) {
      yield full;
    }
  }
}

describe('no IP parsing outside @smd/validation (AC6)', () => {
  it('finds none in apps/api, apps/agent or apps/web', () => {
    const findings: string[] = [];
    for (const app of SCANNED_APPS) {
      for (const file of sourceFiles(join(repoRoot, app))) {
        const text = readFileSync(file, 'utf8');
        for (const [pattern, why] of SIGNS) {
          if (pattern.test(text)) {
            findings.push(
              `${relative(repoRoot, file).split(sep).join('/')}: ${why}`,
            );
          }
        }
      }
    }
    expect(findings).toEqual([]);
  });

  it('would notice hand-rolled parsing (the signs match what they are meant to)', () => {
    const matches = (sample: string): boolean =>
      SIGNS.some(([pattern]) => pattern.test(sample));
    expect(matches('const re = /^(\\d{1,3})\\.(\\d{1,3})/;')).toBe(true);
    expect(matches("import { isIPv4 } from 'node:net';")).toBe(true);
    expect(matches("ip.split('.').map(Number)")).toBe(true);
    expect(matches("import ipaddr from 'ipaddr.js';")).toBe(true);
    expect(matches('const total = items.length;')).toBe(false);
  });
});
