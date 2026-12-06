// Building blocks of the agent archive (E10-2, decision W). Pure Node, no dependencies. The script
// `package-agent.mjs` wires them together; `package-agent.test.mjs` tests them.
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

/** SHA-256 of a file, as lowercase hex. */
export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Every file under `dir` (relative, always with `/`), sorted, without following directory links. */
export function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile())
        out.push(relative(dir, full).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

/** The text of `MANIFEST.sha256`: `<hash>  <path>` per file, sorted, the manifest itself excluded. */
export function buildManifest(dir) {
  return (
    listFiles(dir)
      .filter((file) => file !== 'MANIFEST.sha256')
      .map((file) => `${sha256File(join(dir, file))}  ${file}`)
      .join('\n') + '\n'
  );
}

/** Checks a directory against its manifest. Returns the list of problems (empty means it matches). */
export function verifyManifest(dir) {
  const problems = [];
  const text = readFileSync(join(dir, 'MANIFEST.sha256'), 'utf8');
  const listed = new Set();
  for (const line of text.split('\n').filter(Boolean)) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!match) {
      problems.push(`bad manifest line: ${line.slice(0, 40)}`);
      continue;
    }
    const [, hash, file] = match;
    listed.add(file);
    const full = join(dir, file);
    if (!existsSync(full)) problems.push(`missing: ${file}`);
    else if (sha256File(full) !== hash) problems.push(`changed: ${file}`);
  }
  for (const file of listFiles(dir)) {
    if (file !== 'MANIFEST.sha256' && !listed.has(file))
      problems.push(`unlisted: ${file}`);
  }
  return problems;
}

/** The lines of `SHA256SUMS` for a set of archive files (same format `sha256sum -c` reads). */
export function buildChecksumFile(files) {
  return (
    files
      .map((path) => `${sha256File(path)}  ${basename(path)}`)
      .sort()
      .join('\n') + '\n'
  );
}

/**
 * The directory of an installed package, searched like Node does: `node_modules/<name>` going up from `fromDir`,
 * and, inside a pnpm virtual store, the sibling `<store>/node_modules/<name>`. Returns the real path.
 */
export function resolvePackageDir(name, fromDir) {
  let current = fromDir;
  for (;;) {
    const candidate = join(current, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json')))
      return realpathSync(candidate);
    if (
      basename(dirname(current)) === 'node_modules' ||
      basename(dirname(current)).startsWith('@')
    ) {
      const sibling = join(dirname(current), name);
      if (existsSync(join(sibling, 'package.json')))
        return realpathSync(sibling);
    }
    const parent = dirname(current);
    if (parent === current)
      throw new Error(`cannot find package ${name} from ${fromDir}`);
    current = parent;
  }
}

/**
 * The production dependency closure of a package, as a flat map `name -> { dir, version, workspace }`.
 * A workspace package (a symlink into the repository) is copied as `package.json` plus `dist`; anything else is
 * copied whole. Two different versions of one name are an error: the archive has a flat `node_modules`.
 */
export function collectProductionPackages(appDir) {
  const found = new Map();
  const queue = [{ dir: realpathSync(appDir), root: true }];
  while (queue.length > 0) {
    const { dir, root } = queue.shift();
    const manifest = JSON.parse(
      readFileSync(join(dir, 'package.json'), 'utf8'),
    );
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      const depDir = resolvePackageDir(name, root ? appDir : dir);
      const depManifest = JSON.parse(
        readFileSync(join(depDir, 'package.json'), 'utf8'),
      );
      const workspace = !depDir.split(sep).includes('node_modules');
      const existing = found.get(name);
      if (existing) {
        if (existing.version !== depManifest.version) {
          throw new Error(
            `two versions of ${name}: ${existing.version} and ${depManifest.version}`,
          );
        }
        continue;
      }
      found.set(name, { dir: depDir, version: depManifest.version, workspace });
      queue.push({ dir: depDir, root: false });
    }
  }
  return found;
}

/** Copies the collected packages into `<target>/node_modules`. */
export function copyPackages(packages, target) {
  for (const [name, info] of packages) {
    const dest = join(target, 'node_modules', ...name.split('/'));
    mkdirSync(dest, { recursive: true });
    if (info.workspace) {
      cpSync(join(info.dir, 'package.json'), join(dest, 'package.json'));
      if (!existsSync(join(info.dir, 'dist'))) {
        throw new Error(
          `${name} has no dist: build the workspace packages first (pnpm build)`,
        );
      }
      cpSync(join(info.dir, 'dist'), join(dest, 'dist'), { recursive: true });
    } else {
      cpSync(info.dir, dest, {
        recursive: true,
        dereference: true,
        filter: (src) => basename(src) !== 'node_modules',
      });
    }
  }
}

const FORBIDDEN_NAMES = [
  /(^|\/)\.env(\.|$)/,
  /\.(pem|key|pfx|p12|crt)$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa)/,
  /(^|\/)\.git(\/|$)/,
  /^app\/src\//,
  /^app\/(dist|node_modules\/@smd)\/.*\.test\.(js|mjs|ts)$/,
  /\.tsbuildinfo$/,
];
const FORBIDDEN_CONTENT = [
  [
    /\bsmd[tc]_[A-Za-z0-9_-]{43}\b/,
    'a value shaped like an SMD token or credential',
  ],
  [/service[_-]?role/i, 'the Supabase admin key name'],
  [/-----BEGIN [A-Z]+(?: [A-Z]+)* ?PRIVATE KEY-----/, 'a private key'],
  [
    /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/,
    'a JSON Web Token',
  ],
];
const TEXT_EXTENSIONS =
  /\.(js|mjs|cjs|json|md|txt|sh|ps1|env|example|xml|yml|yaml)$/i;

/** What must not be in an archive. Returns `{ file, reason }` entries; empty means clean. */
export function scanStage(dir) {
  const problems = [];
  for (const file of listFiles(dir)) {
    for (const rule of FORBIDDEN_NAMES) {
      if (rule.test(file))
        problems.push({ file, reason: `forbidden file (${rule})` });
    }
    const full = join(dir, file);
    if (!TEXT_EXTENSIONS.test(file) || statSync(full).size > 5 * 1024 * 1024)
      continue;
    const text = readFileSync(full, 'utf8');
    for (const [pattern, reason] of FORBIDDEN_CONTENT) {
      if (pattern.test(text))
        problems.push({ file, reason: `contains ${reason}` });
    }
  }
  return problems;
}

/** The archive name for a build, for example `smd-agent-1.2.3-linux-x64`. */
export function archiveBaseName(version, os, arch) {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version))
    throw new Error(`not a version: ${version}`);
  if (!['linux', 'win32'].includes(os))
    throw new Error(`unsupported os: ${os}`);
  if (!['x64', 'arm64'].includes(arch))
    throw new Error(`unsupported arch: ${arch}`);
  return `smd-agent-${version}-${os === 'win32' ? 'windows' : 'linux'}-${arch}`;
}
