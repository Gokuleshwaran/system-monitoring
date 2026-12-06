// Sets the product version in the files that carry it: `node infrastructure/release/bump-version.mjs 1.2.3`
// (or `major`, `minor`, `patch`). Then add the changelog section and open a pull request; the tag comes after the merge.
import { readFileSync, writeFileSync } from 'node:fs';
import { isVersion, nextVersion } from './release-lib.mjs';

const pkgPath = 'apps/agent/package.json';
const srcPath = 'apps/agent/src/version.ts';
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const arg = process.argv[2] ?? '';
const target = isVersion(arg) ? arg : nextVersion(pkg.version, arg);
pkg.version = target;
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
const src = readFileSync(srcPath, 'utf8');
writeFileSync(
  srcPath,
  src.replace(/AGENT_VERSION = '[^']*'/, `AGENT_VERSION = '${target}'`),
);
process.stdout.write(
  `Version is now ${target}. Add "## [${target}]" to CHANGELOG.md and open a pull request.\n`,
);
