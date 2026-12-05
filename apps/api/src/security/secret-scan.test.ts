// The CI secret scan (E6-11) finds a committed token or credential and nothing else, and never prints the value.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { CREDENTIAL_PREFIX, TOKEN_PREFIX, generateSecret } from './secrets.js';

const script = fileURLToPath(
  new URL(
    '../../../../infrastructure/scripts/check-secrets.mjs',
    import.meta.url,
  ),
);
const dirs: string[] = [];

function scan(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'smd-scan-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  const result = spawnSync(process.execPath, [script, dir], {
    encoding: 'utf8',
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe('secret scan', () => {
  it('passes a tree with placeholders, prefixes and short look-alikes', () => {
    const result = scan({
      'a.ts':
        "const t = 'fixture_enrollment_token'; const p = 'smdt_'; const q = 'smdc_short';",
      'docs/readme.md':
        'Tokens look like smdt_<43 characters> and credentials like smdc_<43>.',
    });
    expect(result.status).toBe(0);
  });

  it('fails on a committed token or credential and does not print it', () => {
    const token = generateSecret(TOKEN_PREFIX).secret;
    const credential = generateSecret(CREDENTIAL_PREFIX).secret;
    const result = scan({
      'src/leak.ts': `const t = '${token}';`,
      'notes/config.yml': `credential: ${credential}`,
    });
    expect(result.status).toBe(1);
    expect(result.output).toContain('src/leak.ts:1');
    expect(result.output).toContain('notes/config.yml:1');
    expect(result.output).not.toContain(token);
    expect(result.output).not.toContain(credential);
  });
});
