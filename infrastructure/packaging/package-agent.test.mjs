// Tests of the archive building blocks (E10-2). Run with `node --test infrastructure/packaging` (no dependencies).
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  archiveBaseName,
  buildChecksumFile,
  buildManifest,
  collectProductionPackages,
  copyPackages,
  listFiles,
  scanStage,
  sha256File,
  verifyManifest,
} from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const made = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'smd-pkg-'));
  made.push(dir);
  return dir;
}
function put(dir, file, content) {
  const full = join(dir, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe('checksums and manifest', () => {
  it('hashes a file the way sha256sum does', () => {
    const dir = temp();
    put(dir, 'a.txt', 'hello');
    assert.equal(
      sha256File(join(dir, 'a.txt')),
      createHash('sha256').update('hello').digest('hex'),
    );
  });
  it('lists files sorted with forward slashes', () => {
    const dir = temp();
    put(dir, 'b/c.txt', '1');
    put(dir, 'a.txt', '2');
    assert.deepEqual(listFiles(dir), ['a.txt', 'b/c.txt']);
  });
  it('writes a manifest that verifies, and leaves itself out', () => {
    const dir = temp();
    put(dir, 'app/x.js', 'x');
    put(dir, 'VERSION', '1.0.0\n');
    writeFileSync(join(dir, 'MANIFEST.sha256'), buildManifest(dir));
    assert.deepEqual(verifyManifest(dir), []);
    assert.ok(!buildManifest(dir).includes('MANIFEST.sha256'));
  });
  it('detects a changed, a missing and an unlisted file', () => {
    const dir = temp();
    put(dir, 'a.txt', '1');
    put(dir, 'b.txt', '2');
    writeFileSync(join(dir, 'MANIFEST.sha256'), buildManifest(dir));
    put(dir, 'a.txt', 'changed');
    rmSync(join(dir, 'b.txt'));
    put(dir, 'extra.txt', 'new');
    const problems = verifyManifest(dir);
    assert.ok(problems.includes('changed: a.txt'));
    assert.ok(problems.includes('missing: b.txt'));
    assert.ok(problems.includes('unlisted: extra.txt'));
  });
  it('rejects a malformed manifest line', () => {
    const dir = temp();
    put(dir, 'MANIFEST.sha256', 'not a line\n');
    assert.ok(verifyManifest(dir)[0].startsWith('bad manifest line'));
  });
  it('writes SHA256SUMS in the format `sha256sum -c` reads', () => {
    const dir = temp();
    put(dir, 'agent.tar.gz', 'archive');
    const line = buildChecksumFile([join(dir, 'agent.tar.gz')]).trim();
    assert.match(line, /^[0-9a-f]{64} {2}agent\.tar\.gz$/);
  });
});

describe('archive name', () => {
  it('names a build by version, os and arch', () => {
    assert.equal(
      archiveBaseName('1.2.3', 'linux', 'x64'),
      'smd-agent-1.2.3-linux-x64',
    );
    assert.equal(
      archiveBaseName('1.2.3-rc.1', 'win32', 'arm64'),
      'smd-agent-1.2.3-rc.1-windows-arm64',
    );
  });
  it('refuses anything else, so a path or flag cannot be smuggled into a file name', () => {
    assert.throws(() => archiveBaseName('1.2', 'linux', 'x64'));
    assert.throws(() => archiveBaseName('../1.2.3', 'linux', 'x64'));
    assert.throws(() => archiveBaseName('1.2.3', 'darwin', 'x64'));
    assert.throws(() => archiveBaseName('1.2.3', 'linux', 'mips'));
  });
});

describe('content scan', () => {
  it('passes a clean tree', () => {
    const dir = temp();
    put(dir, 'app/dist/index.js', 'console.log(1)');
    put(dir, 'app/node_modules/zod/src/index.ts', 'export {}');
    assert.deepEqual(scanStage(dir), []);
  });
  it('flags environment files, keys and certificates', () => {
    const dir = temp();
    put(dir, 'app/.env', 'A=1');
    put(dir, 'cert.pem', 'x');
    put(dir, 'id_rsa', 'x');
    const files = scanStage(dir).map((p) => p.file);
    assert.ok(
      files.includes('app/.env') &&
        files.includes('cert.pem') &&
        files.includes('id_rsa'),
    );
  });
  it('flags our own source, test files and build info in the agent build', () => {
    const dir = temp();
    put(dir, 'app/src/main.ts', 'x');
    put(dir, 'app/dist/a.test.js', 'x');
    put(dir, 'app/node_modules/@smd/validation/dist/b.test.js', 'x');
    const files = scanStage(dir).map((p) => p.file);
    assert.equal(files.length, 3);
  });
  it('flags a token-shaped value, the admin key name, a private key and a token', () => {
    const dir = temp();
    put(
      dir,
      'a.js',
      `const t = 'smdc_${randomBytes(32).toString('base64url')}';`,
    );
    put(dir, 'b.js', ['SUPABASE', 'SERVICE', 'ROLE', 'KEY'].join('_'));
    put(dir, 'c.json', '-----BEGIN PRIVATE KEY-----');
    put(
      dir,
      'd.js',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop',
    );
    const files = new Set(scanStage(dir).map((p) => p.file));
    assert.deepEqual([...files].sort(), ['a.js', 'b.js', 'c.json', 'd.js']);
  });
});

describe('production dependencies', () => {
  function fakeWorkspace() {
    const root = temp();
    // A workspace package (outside node_modules) and a registry package, linked like pnpm does.
    put(
      root,
      'packages/lib/package.json',
      JSON.stringify({
        name: '@x/lib',
        version: '1.0.0',
        dependencies: { dep: '1.0.0' },
      }),
    );
    put(root, 'packages/lib/dist/index.js', 'export {}');
    put(root, 'packages/lib/src/index.ts', 'secret source');
    put(
      root,
      'store/node_modules/dep/package.json',
      JSON.stringify({ name: 'dep', version: '1.0.0' }),
    );
    put(root, 'store/node_modules/dep/index.js', 'module.exports = 1');
    put(
      root,
      'apps/app/package.json',
      JSON.stringify({
        name: 'app',
        version: '2.0.0',
        dependencies: { '@x/lib': 'workspace:*', dep: '1.0.0' },
        devDependencies: { dev: '1' },
      }),
    );
    put(
      root,
      'store/node_modules/dev/package.json',
      JSON.stringify({ name: 'dev', version: '1.0.0' }),
    );
    mkdirSync(join(root, 'apps/app/node_modules/@x'), { recursive: true });
    symlinkSync(
      join(root, 'packages/lib'),
      join(root, 'apps/app/node_modules/@x/lib'),
      'junction',
    );
    symlinkSync(
      join(root, 'store/node_modules/dep'),
      join(root, 'apps/app/node_modules/dep'),
      'junction',
    );
    mkdirSync(join(root, 'packages/lib/node_modules'), { recursive: true });
    symlinkSync(
      join(root, 'store/node_modules/dep'),
      join(root, 'packages/lib/node_modules/dep'),
      'junction',
    );
    return root;
  }
  it('collects the production closure and no dev dependency', () => {
    const root = fakeWorkspace();
    const found = collectProductionPackages(join(root, 'apps/app'));
    assert.deepEqual([...found.keys()].sort(), ['@x/lib', 'dep']);
    assert.equal(found.get('@x/lib').workspace, true);
    assert.equal(found.get('dep').workspace, false);
  });
  it('copies a workspace package as package.json and dist only', () => {
    const root = fakeWorkspace();
    const target = temp();
    copyPackages(collectProductionPackages(join(root, 'apps/app')), target);
    assert.deepEqual(listFiles(join(target, 'node_modules/@x/lib')), [
      'dist/index.js',
      'package.json',
    ]);
    assert.ok(listFiles(join(target, 'node_modules/dep')).includes('index.js'));
  });
  it('fails for a workspace package that has not been built', () => {
    const root = fakeWorkspace();
    rmSync(join(root, 'packages/lib/dist'), { recursive: true });
    assert.throws(
      () =>
        copyPackages(collectProductionPackages(join(root, 'apps/app')), temp()),
      /no dist/,
    );
  });
  it('refuses two versions of one package (the archive has a flat node_modules)', () => {
    const root = fakeWorkspace();
    put(
      root,
      'store2/node_modules/dep/package.json',
      JSON.stringify({ name: 'dep', version: '2.0.0' }),
    );
    rmSync(join(root, 'packages/lib/node_modules/dep'), {
      recursive: true,
      force: true,
    });
    symlinkSync(
      join(root, 'store2/node_modules/dep'),
      join(root, 'packages/lib/node_modules/dep'),
      'junction',
    );
    assert.throws(
      () => collectProductionPackages(join(root, 'apps/app')),
      /two versions of dep/,
    );
  });
  it('resolves the real agent: zod and the workspace packages, nothing from devDependencies', () => {
    const found = collectProductionPackages(join(repo, 'apps', 'agent'));
    for (const name of [
      'zod',
      '@smd/api-contracts',
      '@smd/shared-types',
      '@smd/validation',
    ]) {
      assert.ok(found.has(name), `missing ${name}`);
    }
    for (const dev of ['typescript', 'vitest', 'eslint'])
      assert.ok(!found.has(dev), `${dev} must not ship`);
  });
});
