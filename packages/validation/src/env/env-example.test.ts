import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findEnvExampleProblems } from './env-example.js';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

function envExampleFiles(): string[] {
  const files = [join(repoRoot, '.env.example')];
  for (const group of ['apps', 'packages']) {
    for (const entry of readdirSync(join(repoRoot, group), {
      withFileTypes: true,
    })) {
      const file = join(repoRoot, group, entry.name, '.env.example');
      if (entry.isDirectory() && existsSync(file)) files.push(file);
    }
  }
  return files.filter((f) => existsSync(f));
}

describe('findEnvExampleProblems', () => {
  it('accepts empty and placeholder values', () => {
    expect(
      findEnvExampleProblems('# note\nA=\nB=4000\nC=http://localhost:4000\n'),
    ).toEqual([]);
  });

  it('flags JWT-like and long token values without echoing them', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.payload.signature';
    const long = 'a'.repeat(40);
    const problems = findEnvExampleProblems(`A=${jwt}\nB=${long}\n`);
    expect(problems).toHaveLength(2);
    expect(problems.join('\n')).not.toContain(jwt);
    expect(problems.join('\n')).not.toContain(long);
  });

  it('flags inline comments', () => {
    expect(findEnvExampleProblems('A=   # API only')).toHaveLength(1);
  });
});

describe('repository .env.example files', () => {
  it('exist for the root and each app', () => {
    const names = envExampleFiles().map((f) => f.replace(repoRoot, ''));
    expect(names).toEqual(
      expect.arrayContaining([
        '.env.example',
        join('apps', 'api', '.env.example'),
        join('apps', 'web', '.env.example'),
        join('apps', 'agent', '.env.example'),
      ]),
    );
  });

  it.each(envExampleFiles())('%s has no secrets', (file) => {
    expect(findEnvExampleProblems(readFileSync(file, 'utf8'))).toEqual([]);
  });
});
