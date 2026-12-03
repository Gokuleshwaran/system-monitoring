// Fails if server-only code or secrets could reach the browser (SMD-24, AC3).
//
//   1. The built output of the browser-safe packages (packages/api-contracts, packages/shared-types) must not
//      import Node.js modules, touch `process`, call `require`, or import the server-only env entry point.
//   2. If the web app has been built, no file under apps/web/.next/static (what browsers download) may contain
//      a marker of server-only code or a secret name.
//
// Run after `pnpm build`. Usage: node infrastructure/scripts/check-browser-bundle.mjs [rootDir]
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const root = resolve(process.argv[2] ?? '.');

const BROWSER_SAFE_DIST = [
  'packages/api-contracts/dist',
  'packages/shared-types/dist',
];
const WEB_STATIC = 'apps/web/.next/static';

const NODE_BUILTINS =
  'fs|path|os|child_process|crypto|http|https|net|tls|stream|url|util|zlib|worker_threads|buffer|process|module|vm|dns|readline';

// Only real import forms count: a comment that mentions a module name is not an import.
const DIST_RULES = [
  [
    new RegExp(`\\bfrom\\s*['"](node:[^'"]+|(?:${NODE_BUILTINS}))['"]`),
    'imports a Node.js module',
  ],
  [
    new RegExp(
      `\\bimport\\s*\\(\\s*['"](node:[^'"]+|(?:${NODE_BUILTINS}))['"]`,
    ),
    'dynamically imports a Node.js module',
  ],
  [/\bprocess\s*\./, 'uses `process`'],
  [/\brequire\s*\(/, 'calls `require`'],
  [
    /(?:from\s*|import\s*\(\s*)['"]@smd\/validation\/env['"]/,
    'imports the server-only env entry point',
  ],
];

// Text that only exists in server-only code (the env helpers) or names a server secret.
const BUNDLE_MARKERS = [
  'Invalid environment configuration',
  'parseEnvOrExit',
  'findEnvExampleProblems',
  'SUPABASE_SERVICE_ROLE_KEY',
];

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (
      /\.(m?js|cjs)$/.test(entry.name) &&
      statSync(full).size < 20 * 1024 * 1024
    )
      yield full;
  }
}

const rel = (file) => relative(root, file).split(sep).join('/');
const problems = [];
let filesChecked = 0;

for (const dir of BROWSER_SAFE_DIST) {
  const full = join(root, dir);
  if (!existsSync(full)) {
    console.error(`${dir} does not exist. Run \`pnpm build\` first.`);
    process.exit(2);
  }
  for (const file of walk(full)) {
    filesChecked += 1;
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      for (const [pattern, why] of DIST_RULES) {
        if (pattern.test(line))
          problems.push(`${rel(file)}:${index + 1}: ${why}`);
      }
    });
  }
}

const staticDir = join(root, WEB_STATIC);
let webChecked = false;
if (existsSync(staticDir)) {
  webChecked = true;
  for (const file of walk(staticDir)) {
    filesChecked += 1;
    const text = readFileSync(file, 'utf8');
    for (const marker of BUNDLE_MARKERS) {
      if (text.includes(marker))
        problems.push(
          `${rel(file)}: browser bundle contains server-only text (${marker})`,
        );
    }
  }
}

if (problems.length > 0) {
  console.error('Browser bundle check failed:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(
  `Browser bundle check passed (${filesChecked} files; web bundle ${webChecked ? 'checked' : 'not built, skipped'}).`,
);
