// The documentation checks of CI (E12-14, E12-18): relative links resolve, every database table is in the data
// dictionary, nothing secret-looking or real-looking is in the documentation. The generated API reference is checked by
// api-reference.mjs. Usage: node infrastructure/scripts/check-docs.mjs
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  brokenLinks,
  scanForSecrets,
  tablesInMigrations,
  undocumentedTables,
} from './docs-lib.mjs';

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name).replaceAll('\\', '/');
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.md')) out.push(p);
  }
  return out;
}

const files = [
  ...walk('docs'),
  'README.md',
  'CHANGELOG.md',
  'CLAUDE.md',
  '.claude/OPEN_DECISIONS.md',
].filter((f) => existsSync(f));
const problems = [];
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const target of brokenLinks(file, text, existsSync))
    problems.push(`${file}: broken link ${target}`);
  // The test register and the run books quote scan patterns and sample IPs on purpose; they are scanned like the rest.
  for (const f of scanForSecrets(text))
    problems.push(`${file}:${f.line}: ${f.kind}`);
}
const migrations = readdirSync('supabase/migrations')
  .filter((n) => n.endsWith('.sql'))
  .map((n) => readFileSync(join('supabase/migrations', n), 'utf8'));
for (const t of undocumentedTables(
  tablesInMigrations(migrations),
  readFileSync('docs/database/data-dictionary.md', 'utf8'),
)) {
  problems.push(
    `docs/database/data-dictionary.md: table ${t} is created by a migration but not described`,
  );
}
if (problems.length > 0) {
  process.stderr.write(
    `Documentation checks failed:\n${problems.map((p) => `  - ${p}`).join('\n')}\n`,
  );
  process.exit(1);
}
process.stdout.write(`Documentation checks passed (${files.length} files).\n`);
