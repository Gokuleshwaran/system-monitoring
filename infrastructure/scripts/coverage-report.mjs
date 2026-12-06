// Reads the coverage summaries the unit test runs wrote (`<workspace>/coverage/coverage-summary.json`), prints the
// critical-module table, adds it to the GitHub job summary, and with --enforce fails when a gate is not met.
// Run `pnpm test:coverage` first. Usage: node infrastructure/scripts/coverage-report.mjs [--enforce]
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluateGates, formatTable } from './coverage-lib.mjs';

const config = JSON.parse(
  readFileSync(new URL('./coverage-gates.json', import.meta.url), 'utf8'),
);
const summaries = {};
for (const workspace of new Set(config.gates.map((g) => g.workspace))) {
  const file = resolve(workspace, 'coverage', 'coverage-summary.json');
  if (!existsSync(file)) continue;
  summaries[workspace] = {
    root: `${resolve(workspace).replaceAll('\\', '/')}`,
    summary: JSON.parse(readFileSync(file, 'utf8')),
  };
}
const results = evaluateGates(summaries, config.gates);
const table = formatTable(results);
process.stdout.write(`${table}\n`);
if (process.env['GITHUB_STEP_SUMMARY'])
  appendFileSync(
    process.env['GITHUB_STEP_SUMMARY'],
    `## Critical-module coverage\n\n${table}\n`,
  );
const failed = results.filter((r) => r.status === 'fail');
if (process.argv.includes('--enforce') && failed.length > 0) {
  process.stderr.write(
    `Coverage gate failed for: ${failed.map((r) => r.gate.name).join(', ')}\n`,
  );
  process.exit(1);
}
