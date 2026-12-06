// Stops a release that is not ready: `node infrastructure/release/check-release.mjs vX.Y.Z`. Checks that the tag is a
// version, that the agent's versions equal it, and that the changelog has a section for it. `--no-changelog` skips the
// changelog check: only the dry run of the release workflow uses it, because the current version has no release section.
import { readFileSync } from 'node:fs';
import { checkReleaseVersion, extractNotes, parseTag } from './release-lib.mjs';

const tag = process.argv[2] ?? '';
const skipChangelog = process.argv.includes('--no-changelog');
const agentPackageVersion = JSON.parse(
  readFileSync('apps/agent/package.json', 'utf8'),
).version;
const agentSourceVersion = /AGENT_VERSION = '([^']+)'/.exec(
  readFileSync('apps/agent/src/version.ts', 'utf8'),
)?.[1];
const problems = checkReleaseVersion(tag, {
  agentPackageVersion,
  agentSourceVersion,
});
const parsed = parseTag(tag);
if (
  parsed &&
  !skipChangelog &&
  extractNotes(readFileSync('CHANGELOG.md', 'utf8'), parsed.version) === null
) {
  problems.push(
    `CHANGELOG.md has no non-empty section "## [${parsed.version}]"`,
  );
}
if (problems.length > 0) {
  process.stderr.write(
    `Release ${tag} is not ready:\n${problems.map((p) => `  - ${p}`).join('\n')}\n`,
  );
  process.exit(1);
}
process.stdout.write(`Release ${tag} is ready (version ${parsed.version}).\n`);
