// Writes (`--write`) or checks (default) docs/api/reference.md against the built contracts.
//   pnpm build:packages && node infrastructure/scripts/api-reference.mjs [--write]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { renderReference } from './api-reference-lib.mjs';

const target = 'docs/api/reference.md';
if (!existsSync('packages/api-contracts/dist/surface.js')) {
  process.stderr.write(
    'The packages are not built. Run `pnpm build:packages` first.\n',
  );
  process.exit(2);
}
const { contractSurface } =
  await import('../../packages/api-contracts/dist/surface.js');
const { ERROR_CATALOG } =
  await import('../../packages/shared-types/dist/index.js');
const text = renderReference(contractSurface(), ERROR_CATALOG);
if (process.argv.includes('--write')) {
  writeFileSync(target, text);
  process.stdout.write(
    `Wrote ${target}. Run prettier on it (pnpm format) before committing.\n`,
  );
} else {
  const current = existsSync(target) ? readFileSync(target, 'utf8') : '';
  // The committed file is Prettier-formatted; compare ignoring table padding and blank-line differences.
  const norm = (s) =>
    s
      .replace(/[ \t]+/g, ' ')
      .replace(/\|\s*-+\s*/g, '|-')
      .replace(/\n{2,}/g, '\n')
      .trim();
  if (norm(current) !== norm(text)) {
    process.stderr.write(
      `${target} is out of date: run \`pnpm build:packages && pnpm docs:api\`, format it, and commit.\n`,
    );
    process.exit(1);
  }
  process.stdout.write(`${target} is current.\n`);
}
