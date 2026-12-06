// Prints the changelog section of a release: `node infrastructure/release/release-notes.mjs vX.Y.Z > notes.md`.
import { readFileSync } from 'node:fs';
import { extractNotes, parseTag } from './release-lib.mjs';

const parsed = parseTag(process.argv[2] ?? '');
if (!parsed) {
  process.stderr.write('usage: release-notes.mjs vMAJOR.MINOR.PATCH\n');
  process.exit(2);
}
const notes = extractNotes(
  readFileSync('CHANGELOG.md', 'utf8'),
  parsed.version,
);
if (notes === null) {
  process.stderr.write(`CHANGELOG.md has no section for ${parsed.version}\n`);
  process.exit(1);
}
process.stdout.write(`${notes}\n`);
