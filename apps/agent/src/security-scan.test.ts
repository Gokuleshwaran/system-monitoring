import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// E4-6 AC6 and epic AC5: no second machine identity is created, and no shell is used outside the allow-listed
// runners. Scans the agent's shipped source (tests excluded).
const root = dirname(fileURLToPath(import.meta.url));

function sources(dir: string = root): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : [];
  });
}

const name = (file: string) => relative(root, file).replaceAll('\\', '/');
const files = sources();

// Only these files may start a process; each uses an allow-listed command with fixed arguments.
const PROCESS_SPAWNERS = new Set([
  'collectors/exec.ts',
  'collectors/windows/powershell-host.ts',
  'collectors/gpu/nvidia-stream.ts',
]);

describe('agent source scan', () => {
  it('finds the sources', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('never creates or sends a machine_id or a hardware identifier', () => {
    const offenders = files.filter((file) =>
      /machine_?id|machineguid|\bmac_?address\b|serial_?number/i.test(
        readFileSync(file, 'utf8'),
      ),
    );
    expect(offenders.map(name)).toEqual([]);
  });

  it('starts processes only from the allow-listed runners', () => {
    const offenders = files.filter(
      (file) =>
        /node:child_process|from 'child_process'/.test(
          readFileSync(file, 'utf8'),
        ) && !PROCESS_SPAWNERS.has(name(file)),
    );
    expect(offenders.map(name)).toEqual([]);
  });

  it('never reads process command lines, environments, owners or paths (E4-14, E4-15)', () => {
    const forbidden =
      /\/(?:cmdline|environ|cwd|exe|maps|root)\b|\b(?:CommandLine|ExecutablePath|UserName|GetOwner|Environment)\b/;
    const comment = /^\s*(?:\/\/|\*|\/\*)/;
    const offenders = files.filter((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .some((line) => !comment.test(line) && forbidden.test(line)),
    );
    expect(offenders.map(name)).toEqual([]);
  });

  it('never enables a shell and never calls exec or execSync', () => {
    const offenders = files.filter((file) => {
      const text = readFileSync(file, 'utf8');
      return (
        /shell:\s*true/.test(text) ||
        /(?<![.\w])(?:exec|execSync|spawnSync|execFileSync)\(/.test(text)
      );
    });
    expect(offenders.map(name)).toEqual([]);
  });
});
