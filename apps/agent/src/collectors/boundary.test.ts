import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : [];
  });
}

const IMPORT = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

// E4-2 AC4: collection is kept apart from transport and queue code.
describe('collector boundary', () => {
  const files = sourceFiles(here);

  it('finds the collector sources', () => {
    expect(files.length).toBeGreaterThan(2);
  });

  it('imports no transport or queue module', () => {
    const offenders: string[] = [];
    for (const file of files) {
      for (const match of readFileSync(file, 'utf8').matchAll(IMPORT)) {
        const target = match[1] ?? '';
        if (/(^|\/)(transport|queue)(\/|$|\.)/.test(target)) {
          offenders.push(`${file} imports ${target}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the matcher recognises a forbidden import', () => {
    const sample = "import { send } from '../transport/index.js';";
    const found = [...sample.matchAll(IMPORT)].map((m) => m[1] ?? '');
    expect(found.some((t) => /(^|\/)(transport|queue)(\/|$|\.)/.test(t))).toBe(
      true,
    );
  });
});
