// Fails when a value shaped like one of OUR secrets is committed (E6-11, threat T10): an enrollment token
// (`smdt_` plus 43 URL-safe characters) or an agent credential (`smdc_` plus 43). Tests generate such values at run
// time and fixtures use `fixture_...` placeholders, so a literal match is always a mistake. Supabase keys are
// checked by the sibling script of the Supabase admin key. Matched values are never printed.
//
// Usage: node infrastructure/scripts/check-secrets.mjs [rootDir]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const root = resolve(process.argv[2] ?? '.');
const PATTERN = /\bsmd[tc]_[A-Za-z0-9_-]{43}\b/;
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'coverage',
  'playwright-report',
  'test-results',
]);

function listFiles() {
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    return out.split('\0').filter(Boolean);
  } catch {
    const files = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name));
        } else {
          files.push(
            relative(root, join(dir, entry.name)).split(sep).join('/'),
          );
        }
      }
    };
    walk(root);
    return files;
  }
}

const violations = [];
for (const file of listFiles()) {
  const full = join(root, file);
  if (
    !existsSync(full) ||
    !statSync(full).isFile() ||
    statSync(full).size > 2 * 1024 * 1024
  )
    continue;
  let text;
  try {
    text = readFileSync(full, 'utf8');
  } catch {
    continue;
  }
  if (text.includes('\0')) continue;
  text.split(/\r?\n/).forEach((line, index) => {
    if (PATTERN.test(line)) {
      violations.push(
        `${file}:${index + 1}: a value shaped like an enrollment token or agent credential is committed`,
      );
    }
  });
}

if (violations.length > 0) {
  console.error('Secret scan failed:');
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log('Secret scan passed.');
