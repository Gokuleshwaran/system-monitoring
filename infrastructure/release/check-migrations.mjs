// Checks the migrations before they are applied to an environment (E12-8):
//   node infrastructure/release/check-migrations.mjs [--since <git ref>] [--approved]
// Names are checked for all migrations. With --since only the migration files added or changed since that ref are
// scanned for destructive statements; without it, none are (the history is already applied). Exit code 3 when a
// destructive statement is found and --approved is not given (the owner's explicit approval, decision Y); 1 for a bad name.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkMigrationNames,
  destructiveStatements,
} from './migration-lib.mjs';

const dir = 'supabase/migrations';
const argv = process.argv.slice(2);
const since = argv.includes('--since')
  ? argv[argv.indexOf('--since') + 1]
  : undefined;
const approved = argv.includes('--approved');

const names = readdirSync(dir)
  .filter((n) => n.endsWith('.sql'))
  .sort();
const nameProblems = checkMigrationNames(names);
if (nameProblems.length > 0) {
  process.stderr.write(
    `Migration names:\n${nameProblems.map((p) => `  - ${p}`).join('\n')}\n`,
  );
  process.exit(1);
}
let changed = [];
if (since) {
  const out = execFileSync(
    'git',
    ['diff', '--name-only', '--diff-filter=AM', `${since}..HEAD`, '--', dir],
    { encoding: 'utf8' },
  );
  changed = out
    .split('\n')
    .filter((l) => l.endsWith('.sql'))
    .map((l) => l.split('/').pop());
}
let destructive = 0;
for (const name of changed) {
  for (const s of destructiveStatements(
    readFileSync(join(dir, name), 'utf8'),
  )) {
    destructive += 1;
    process.stdout.write(
      `DESTRUCTIVE ${name}:${s.line} ${s.kind}: ${s.statement}\n`,
    );
  }
}
process.stdout.write(
  `${names.length} migrations, ${changed.length} new or changed since ${since ?? '(not compared)'}, ${destructive} destructive statements.\n`,
);
if (destructive > 0 && !approved) {
  process.stderr.write(
    "A destructive migration needs the owner's explicit approval (re-run with --approved, decision Y).\n",
  );
  process.exit(3);
}
