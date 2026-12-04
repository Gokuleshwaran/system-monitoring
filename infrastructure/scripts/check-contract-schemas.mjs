// Fails when a contract change would break existing clients, unless the API version path was bumped
// (story E3-11, AC2). Compares the surface of every endpoint contract (paths, roles, request and response
// fields with their types and whether they are required) with the committed baseline.
//
//   pnpm build:packages && pnpm check:contracts      check (CI)
//   pnpm build:packages && pnpm contracts:update     rewrite the baseline after an intended change
//
// Rules: a removed or renamed field, a changed type, a newly required request field, a removed endpoint or a
// lost role is breaking and fails while `API_BASE_PATH` is unchanged (bump it to /api/v2 first). A compatible
// change (new endpoint, new optional field) also fails until the baseline is updated, so the change is
// reviewed in the diff of `contract-baseline.json`.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const rootArg = process.argv[2];
const root = resolve(rootArg && !rootArg.startsWith('-') ? rootArg : '.');
const update = process.argv.includes('--update');
const baselinePath = resolve(
  root,
  'packages/api-contracts/contract-baseline.json',
);
const surfaceModule = resolve(root, 'packages/api-contracts/dist/surface.js');

let surface;
try {
  surface = await import(pathToFileURL(surfaceModule).href);
} catch {
  console.error(
    'Contract check: packages are not built. Run `pnpm build:packages` first.',
  );
  process.exit(1);
}

const current = JSON.parse(JSON.stringify(surface.contractSurface()));

if (update) {
  writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`);
  console.log(
    `Contract baseline updated (${current.contracts.length} endpoints).`,
  );
  process.exit(0);
}

let baseline;
try {
  baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
} catch {
  console.error(
    'Contract check: no baseline found. Run `pnpm contracts:update` and commit the result.',
  );
  process.exit(1);
}

const diff = surface.compareSurfaces(baseline, current);
const versionBumped = baseline.api_base_path !== current.api_base_path;

if (versionBumped) {
  // A new version path is the one allowed way to break clients, but the baseline must record it in the same
  // change; otherwise this check would stay disabled for every later commit.
  console.error(
    `API version path changed (${baseline.api_base_path} -> ${current.api_base_path}) but the baseline still records the old one.`,
  );
  console.error(
    'Run `pnpm contracts:update` and commit contract-baseline.json (breaking changes are allowed now).',
  );
  process.exit(1);
}
if (diff.breaking.length > 0) {
  console.error(`Breaking contract change(s) under ${current.api_base_path}:`);
  for (const line of diff.breaking) console.error(`  - ${line}`);
  console.error(
    'Bump the API version path (and keep the old one served) or revert the change.',
  );
  process.exit(1);
}
if (diff.additive.length > 0) {
  console.error('Compatible contract change(s) are not in the baseline:');
  for (const line of diff.additive) console.error(`  - ${line}`);
  console.error(
    'Run `pnpm contracts:update` and commit contract-baseline.json.',
  );
  process.exit(1);
}
console.log(
  `Contract check passed (${current.contracts.length} endpoints match the baseline).`,
);
