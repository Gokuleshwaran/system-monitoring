// Fails if any workspace tsconfig disables strict mode or does not extend the base config.
// Usage: node infrastructure/scripts/check-strict.mjs [rootDir]
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '.');
const workspaceDirs = ['apps', 'packages'].flatMap((group) => {
  const dir = join(root, group);
  return existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => join(dir, e.name))
    : [];
});

const errors = [];
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    errors.push(`${file}: cannot parse (${err.message})`);
    return null;
  }
};

const base = join(root, 'tsconfig.base.json');
const baseConfig = existsSync(base) ? readJson(base) : null;
if (!baseConfig) errors.push(`${base}: missing or unreadable`);
else if (baseConfig.compilerOptions?.strict !== true)
  errors.push(`${base}: compilerOptions.strict must be true`);

for (const dir of workspaceDirs) {
  const file = join(dir, 'tsconfig.json');
  if (!existsSync(file)) {
    errors.push(`${file}: missing`);
    continue;
  }
  const config = readJson(file);
  if (!config) continue;
  if (config.compilerOptions?.strict === false)
    errors.push(`${file}: overrides strict to false`);
  if (!String(config.extends ?? '').endsWith('tsconfig.base.json'))
    errors.push(`${file}: must extend tsconfig.base.json`);
}

if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`strict check OK (${workspaceDirs.length} workspaces)`);
