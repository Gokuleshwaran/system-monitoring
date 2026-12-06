// Builds the versioned agent archive for one OS (E10-2, decision W):
//
//   node infrastructure/packaging/package-agent.mjs --os linux|win32 --arch x64|arm64 [--out DIR]
//        [--runtime-archive FILE] [--dev-no-runtime]
//
// Run `pnpm build` first (the agent and the workspace packages must be built). The archive holds the agent build, its
// production dependencies, the pinned Node.js runtime (node-runtime.json, verified by SHA-256), the install and
// uninstall scripts, a `MANIFEST.sha256` of every file and the version. Next to the archive it writes `SHA256SUMS`.
// Nothing here signs (no certificate in release 1) or uploads. `--dev-no-runtime` builds without the runtime for
// local checks; such an archive says so in its name and is never a release.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  archiveBaseName,
  buildChecksumFile,
  buildManifest,
  collectProductionPackages,
  copyPackages,
  scanStage,
  sha256File,
  verifyManifest,
} from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');

function args(argv) {
  const out = {
    os: undefined,
    arch: 'x64',
    out: join(root, 'dist-packages'),
    runtimeArchive: undefined,
    noRuntime: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--os') out.os = argv[++i];
    else if (a === '--arch') out.arch = argv[++i];
    else if (a === '--out') out.out = resolve(argv[++i]);
    else if (a === '--runtime-archive') out.runtimeArchive = resolve(argv[++i]);
    else if (a === '--dev-no-runtime') out.noRuntime = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

function run(command, commandArgs, options = {}) {
  execFileSync(command, commandArgs, { stdio: 'inherit', ...options });
}

function has(command) {
  try {
    execFileSync(command, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    try {
      execFileSync(command, ['-v'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
}

async function fetchRuntime(entry, version, into) {
  const url = `https://nodejs.org/dist/${version}/${entry.file}`;
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`download failed (${response.status}): ${url}`);
  const target = join(into, entry.file);
  writeFileSync(target, Buffer.from(await response.arrayBuffer()));
  return target;
}

/** Puts only the node executable of a runtime archive into `dest`. */
function extractRuntime(os, archive, dest) {
  mkdirSync(dest, { recursive: true });
  if (os === 'linux') {
    // The archive is `node-vX-linux-x64/bin/node`; keep the executable only.
    run('tar', [
      '-xzf',
      archive,
      '--strip-components=2',
      '-C',
      dest,
      '--wildcards',
      '*/bin/node',
    ]);
  } else if (has('unzip')) {
    run('unzip', ['-j', '-o', '-q', archive, '*/node.exe', '-d', dest]);
  } else {
    run('tar', [
      '-xf',
      archive,
      '--strip-components=1',
      '-C',
      dest,
      '--wildcards',
      '*/node.exe',
    ]);
  }
}

/** GNU tar reads `C:\path` as a remote `host:path`; `--force-local` stops that (it matters on a Windows host). */
function tarArgs(extra) {
  let gnu;
  try {
    gnu = execFileSync('tar', ['--version'], { encoding: 'utf8' }).includes(
      'GNU tar',
    );
  } catch {
    return extra;
  }
  return gnu ? ['--force-local', ...extra] : extra;
}

/** The tar that writes zip files (bsdtar / libarchive): `tar` itself, or Windows' own tar.exe, or null. */
function bsdtarCommand() {
  const candidates = ['tar'];
  if (process.platform === 'win32' && process.env['SystemRoot']) {
    candidates.push(join(process.env['SystemRoot'], 'System32', 'tar.exe'));
  }
  for (const command of candidates) {
    try {
      if (
        execFileSync(command, ['--version'], { encoding: 'utf8' }).includes(
          'bsdtar',
        )
      )
        return command;
    } catch {
      // try the next one
    }
  }
  return null;
}

/** Writes a zip with `zip` or bsdtar; fails clearly when neither is there (GNU tar cannot write zip files). */
function zipDirectory(parent, name, outFile) {
  const bsdtar = bsdtarCommand();
  if (has('zip')) run('zip', ['-r', '-q', outFile, name], { cwd: parent });
  else if (bsdtar)
    run(bsdtar, ['-a', '-c', '-f', outFile, name], { cwd: parent });
  else
    throw new Error('cannot write a zip file: install `zip` (or use a bsdtar)');
  const magic = readFileSync(outFile).subarray(0, 2).toString('latin1');
  if (magic !== 'PK')
    throw new Error(`the archive is not a zip file: ${outFile}`);
}

async function main() {
  const options = args(process.argv.slice(2));
  const agentDir = join(root, 'apps', 'agent');
  const version = JSON.parse(
    readFileSync(join(agentDir, 'package.json'), 'utf8'),
  ).version;
  const base =
    archiveBaseName(version, options.os, options.arch) +
    (options.noRuntime ? '-noruntime' : '');
  if (!existsSync(join(agentDir, 'dist', 'index.js'))) {
    throw new Error('apps/agent/dist is missing: run `pnpm build` first');
  }

  const work = join(options.out, '.work', base);
  const stage = join(work, base);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(stage, 'app'), { recursive: true });

  // Program: the agent build and its production dependencies (flat node_modules).
  cpSync(join(agentDir, 'dist'), join(stage, 'app', 'dist'), {
    recursive: true,
  });
  writeFileSync(
    join(stage, 'app', 'package.json'),
    JSON.stringify(
      { name: '@smd/agent', version, private: true, type: 'module' },
      null,
      2,
    ) + '\n',
  );
  copyPackages(collectProductionPackages(agentDir), join(stage, 'app'));

  // Runtime: pinned and verified.
  if (!options.noRuntime) {
    const pins = JSON.parse(
      readFileSync(join(here, 'node-runtime.json'), 'utf8'),
    );
    const entry = pins.archives[`${options.os}-${options.arch}`];
    if (!entry)
      throw new Error(`no pinned runtime for ${options.os}-${options.arch}`);
    const archive =
      options.runtimeArchive ?? (await fetchRuntime(entry, pins.version, work));
    if (sha256File(archive) !== entry.sha256) {
      throw new Error(
        `the Node.js runtime archive does not match its pinned SHA-256: ${basename(archive)}`,
      );
    }
    extractRuntime(options.os, archive, join(stage, 'runtime'));
    writeFileSync(join(stage, 'NODE_VERSION'), `${pins.version}\n`);
  }

  // The Windows service wrapper (WinSW), pinned and verified, shipped only in the Windows archive.
  if (options.os === 'win32' && !options.noRuntime) {
    const pins = JSON.parse(
      readFileSync(join(here, 'node-runtime.json'), 'utf8'),
    );
    const winsw = pins.winsw;
    const response = await fetch(winsw.url);
    if (!response.ok)
      throw new Error(`download failed (${response.status}): ${winsw.url}`);
    const wrapperPath = join(work, winsw.file);
    writeFileSync(wrapperPath, Buffer.from(await response.arrayBuffer()));
    if (sha256File(wrapperPath) !== winsw.sha256) {
      throw new Error(
        `the service wrapper does not match its pinned SHA-256: ${winsw.file}`,
      );
    }
    mkdirSync(join(stage, 'service'), { recursive: true });
    cpSync(wrapperPath, join(stage, 'service', 'SmdAgent.exe'));
    writeFileSync(
      join(stage, 'service', 'WRAPPER_VERSION'),
      `WinSW ${winsw.version}\n`,
    );
  }

  // Install scripts, config template, version.
  const osDir = options.os === 'win32' ? 'windows' : 'linux';
  cpSync(join(here, 'agent', osDir), join(stage, 'install'), {
    recursive: true,
  });
  // A checkout may not keep the executable bit (Windows, some CI setups); the archive must.
  for (const script of readdirSync(join(stage, 'install'))) {
    if (script.endsWith('.sh'))
      chmodSync(join(stage, 'install', script), 0o755);
  }
  cpSync(
    join(here, 'agent', 'agent.env.example'),
    join(stage, 'agent.env.example'),
  );
  cpSync(join(here, 'agent', 'README.txt'), join(stage, 'README.txt'));
  writeFileSync(join(stage, 'VERSION'), `${version}\n`);

  const problems = scanStage(stage);
  if (problems.length > 0) {
    throw new Error(
      `the archive content scan failed:\n${problems.map((p) => `  ${p.file}: ${p.reason}`).join('\n')}`,
    );
  }
  writeFileSync(join(stage, 'MANIFEST.sha256'), buildManifest(stage));
  const check = verifyManifest(stage);
  if (check.length > 0)
    throw new Error(`manifest self-check failed: ${check.join(', ')}`);

  mkdirSync(options.out, { recursive: true });
  const archiveFile = join(
    options.out,
    options.os === 'win32' ? `${base}.zip` : `${base}.tar.gz`,
  );
  rmSync(archiveFile, { force: true });
  if (options.os === 'win32') zipDirectory(work, base, archiveFile);
  else run('tar', tarArgs(['-czf', archiveFile, '-C', work, base]));
  writeFileSync(
    join(options.out, `SHA256SUMS.${options.os}-${options.arch}`),
    buildChecksumFile([archiveFile]),
  );
  rmSync(work, { recursive: true, force: true });
  process.stdout.write(`${archiveFile}\n`);
}

main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
