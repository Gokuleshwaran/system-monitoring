// Fails when a scan exception has expired, has no reason, lasts longer than 90 days, or is ignored without being listed.
import { existsSync, readFileSync } from 'node:fs';
import { checkExceptions } from './exceptions-lib.mjs';

const list = existsSync('security-exceptions.json')
  ? JSON.parse(readFileSync('security-exceptions.json', 'utf8')).exceptions
  : [];
const ignore = existsSync('.trivyignore')
  ? readFileSync('.trivyignore', 'utf8')
  : '';
const problems = checkExceptions(list, ignore, new Date());
if (problems.length > 0) {
  process.stderr.write(
    `Security exceptions:\n${problems.map((p) => `  - ${p}`).join('\n')}\n`,
  );
  process.exit(1);
}
process.stdout.write(`Security exceptions OK (${list.length} listed).\n`);
