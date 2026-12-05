// Fails if the Supabase service-role key is referenced where it must never appear (SMD-19, AC6).
//
// Two rules:
//   1. Key VALUES (an `sb_secret_...` key, or a JWT whose role is service_role) are never allowed in
//      any file, anywhere.
//   2. The key NAME (SUPABASE_SERVICE_ROLE_KEY and spelling variants) may appear only in documentation
//      and project instructions, in supabase/ (config and migrations), in .env.example placeholders at the
//      repository root, and in the tooling that enforces this rule.
//      It must never appear in apps/api (the API connects as the smd_api role, decision R), apps/web,
//      apps/agent or the shared packages.
//
// Usage: node infrastructure/scripts/check-service-role-key.mjs [rootDir]
// Scans the files git tracks plus new files that are not ignored. Matched values are never printed.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { Buffer } from 'node:buffer';

const root = resolve(process.argv[2] ?? '.');

// Paths (relative, with forward slashes) where mentioning the key NAME is fine.
const NAME_ALLOWED = [
  'docs/',
  '.claude/',
  'supabase/',
  '.github/',
  'CLAUDE.md',
  'README.md',
  'CONTRIBUTING.md',
  '.env.example',
  'eslint.config.mjs',
  'package.json',
  'infrastructure/scripts/check-service-role-key.mjs',
  'infrastructure/scripts/check-browser-bundle.mjs',
];

const NAME_PATTERN = /SERVICE[-_ ]?ROLE[-_ ]?KEY/i;
const SB_SECRET_PATTERN = /sb_secret_[A-Za-z0-9_-]{10,}/;
const JWT_PATTERN =
  /eyJ[A-Za-z0-9_-]{8,}\.(eyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}/g;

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
    // Not a git checkout (for example a test fixture): walk the directory instead.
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

function isServiceRoleJwt(payloadB64) {
  try {
    const json = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    );
    return json?.role === 'service_role';
  } catch {
    return false;
  }
}

const isAllowedForName = (file) =>
  NAME_ALLOWED.some((allowed) =>
    allowed.endsWith('/') ? file.startsWith(allowed) : file === allowed,
  );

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
  if (text.includes('\0')) continue; // binary

  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    const where = `${file}:${index + 1}`;
    if (SB_SECRET_PATTERN.test(line)) {
      violations.push(
        `${where}: a Supabase secret key value (sb_secret_...) is committed`,
      );
    }
    for (const match of line.matchAll(JWT_PATTERN)) {
      if (isServiceRoleJwt(match[1])) {
        violations.push(`${where}: a service_role JWT is committed`);
      }
    }
    if (NAME_PATTERN.test(line) && !isAllowedForName(file)) {
      violations.push(
        `${where}: the service-role key may only be referenced in apps/api (and docs/config)`,
      );
    }
  });
}

if (violations.length > 0) {
  console.error('Service-role key check failed:');
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log('Service-role key check passed.');
