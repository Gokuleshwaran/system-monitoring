import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { POWERSHELL_ARGS } from '../commands.js';
import {
  PowerShellHost,
  RECYCLE_AFTER_CALLS,
  parseOutput,
  wrapScript,
} from './powershell-host.js';
import type { HostScript } from './powershell-host.js';

const script: HostScript = { id: 'test', body: 'Get-Date' };

type FakeChild = ChildProcessWithoutNullStreams & { killed: boolean };

/** A fake host: replies to each written command through `reply(command, push)`. */
function fakeChild(
  reply: (command: string, push: (text: string) => void) => void,
): FakeChild {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, {
    stdout,
    stdin,
    stderr: new PassThrough(),
    killed: false,
    kill() {
      child.killed = true;
      emitter.emit('exit', null);
      return true;
    },
  });
  stdin.on('data', (chunk: Buffer) =>
    reply(chunk.toString(), (text) => stdout.write(text)),
  );
  return child as unknown as FakeChild;
}

const markerOf = (command: string) =>
  /Write-Output '(__SMD_END_\d+__)'/.exec(command)?.[1] ?? '';

describe('wrapScript', () => {
  it('refuses a multi-line script', () => {
    expect(() => wrapScript({ id: 'x', body: 'a\nb' }, 'm')).toThrow(
      'single line',
    );
  });
});

describe('parseOutput', () => {
  it('reads the last line as JSON', () => {
    expect(parseOutput('noise\n{"a":1}\n')).toEqual({
      ok: true,
      json: { a: 1 },
    });
    expect(parseOutput('null\n')).toEqual({ ok: true, json: null });
  });
  it('maps the fixed marker words and garbage', () => {
    expect(parseOutput('__SMD_DENIED__')).toEqual({
      ok: false,
      reason: 'permission_denied',
    });
    expect(parseOutput('__SMD_FAILED__')).toEqual({
      ok: false,
      reason: 'error',
    });
    expect(parseOutput('not json')).toEqual({ ok: false, reason: 'error' });
    expect(parseOutput('')).toEqual({ ok: false, reason: 'error' });
  });
});

describe('PowerShellHost', () => {
  it('returns parsed output and reuses one process', async () => {
    let spawned = 0;
    const host = new PowerShellHost(() => {
      spawned += 1;
      return fakeChild((cmd, push) => push(`[1,2]\n${markerOf(cmd)}\n`));
    });
    expect(await host.run(script)).toEqual({ ok: true, json: [1, 2] });
    expect(await host.run(script)).toEqual({ ok: true, json: [1, 2] });
    expect(spawned).toBe(1);
    host.close();
  });

  it('handles output split across chunks', async () => {
    const host = new PowerShellHost(() =>
      fakeChild((cmd, push) => {
        const marker = markerOf(cmd);
        push('{"a"');
        push(`:5}\n${marker.slice(0, 6)}`);
        push(`${marker.slice(6)}\n`);
      }),
    );
    expect(await host.run(script)).toEqual({ ok: true, json: { a: 5 } });
    host.close();
  });

  it('kills a host that times out and starts a new one for the next call', async () => {
    const children: FakeChild[] = [];
    let first = true;
    const host = new PowerShellHost(
      () => {
        const hang = first;
        first = false;
        const child = fakeChild((cmd, push) => {
          if (!hang) push(`1\n${markerOf(cmd)}\n`);
        });
        children.push(child);
        return child;
      },
      30,
      0,
    );
    expect(await host.run(script)).toEqual({ ok: false, reason: 'error' });
    expect(children[0]?.killed).toBe(true);
    expect(await host.run(script)).toEqual({ ok: true, json: 1 });
    expect(children).toHaveLength(2);
    host.close();
  });

  it('gives the first call on a new host extra time for its start, then the normal timeout', async () => {
    const children: FakeChild[] = [];
    // Every reply takes 80 ms; the normal timeout is 30 ms and the start-up grace 500 ms.
    const host = new PowerShellHost(
      () => {
        const child = fakeChild((cmd, push) => {
          setTimeout(
            () =>
              push(`1
${markerOf(cmd)}
`),
            80,
          );
        });
        children.push(child);
        return child;
      },
      30,
      500,
    );
    // Cold: the 80 ms reply is past the normal timeout but inside the grace, so it counts.
    expect(await host.run(script)).toEqual({ ok: true, json: 1 });
    expect(children[0]?.killed).toBe(false);
    // Warm: the same 80 ms reply now exceeds the normal timeout, so the host is cut off and replaced.
    expect(await host.run(script)).toEqual({ ok: false, reason: 'error' });
    expect(children[0]?.killed).toBe(true);
    // The replacement host is cold again and gets the grace.
    expect(await host.run(script)).toEqual({ ok: true, json: 1 });
    expect(children).toHaveLength(2);
    host.close();
  });

  it('replaces a host that exits on its own', async () => {
    let spawned = 0;
    const host = new PowerShellHost(() => {
      spawned += 1;
      const dies = spawned === 1;
      const child: FakeChild = fakeChild((cmd, push) => {
        if (dies) child.kill();
        else push(`2\n${markerOf(cmd)}\n`);
      });
      return child;
    });
    expect(await host.run(script)).toEqual({ ok: false, reason: 'error' });
    expect(await host.run(script)).toEqual({ ok: true, json: 2 });
    host.close();
  });

  it('reports a missing executable as unsupported', async () => {
    const host = new PowerShellHost(() => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    expect(await host.run(script)).toEqual({
      ok: false,
      reason: 'unsupported',
    });
  });

  it('runs calls one at a time, in order', async () => {
    const order: string[] = [];
    const host = new PowerShellHost(() =>
      fakeChild((cmd, push) => {
        order.push('start');
        setTimeout(() => {
          order.push('end');
          push(`1\n${markerOf(cmd)}\n`);
        }, 5);
      }),
    );
    await Promise.all([host.run(script), host.run(script), host.run(script)]);
    expect(order).toEqual(['start', 'end', 'start', 'end', 'start', 'end']);
    host.close();
  });

  it('recycles the host after many calls and refuses calls once closed', async () => {
    let spawned = 0;
    const host = new PowerShellHost(() => {
      spawned += 1;
      return fakeChild((cmd, push) => push(`1\n${markerOf(cmd)}\n`));
    });
    for (let i = 0; i <= RECYCLE_AFTER_CALLS; i += 1) await host.run(script);
    expect(spawned).toBe(2);
    host.close();
    expect(await host.run(script)).toEqual({ ok: false, reason: 'error' });
  });
});

// Real PowerShell, only on Windows (the CI windows job runs it).
describe.skipIf(process.platform !== 'win32')('real PowerShell host', () => {
  it('runs a fixed query and returns JSON', async () => {
    const host = new PowerShellHost();
    try {
      const result = await host.run({
        id: 'real',
        body: '@{ a = 1 + 1; b = "x" }',
      });
      expect(result).toEqual({ ok: true, json: { a: 2, b: 'x' } });
      const again = await host.run({ id: 'real2', body: '1,2,3' });
      expect(again).toEqual({ ok: true, json: [1, 2, 3] });
    } finally {
      host.close();
    }
  }, 30_000);
});

describe('how the host is started', () => {
  it('reads its commands in a loop and never uses `-Command -` (a mode that stalls on lines with ; or try)', () => {
    expect(POWERSHELL_ARGS).not.toContain('-');
    const last = POWERSHELL_ARGS[POWERSHELL_ARGS.length - 1] ?? '';
    expect(last).toContain('[Console]::In.ReadLine()');
    expect(last).toContain('Invoke-Expression');
    expect(POWERSHELL_ARGS.slice(0, 3)).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-Command',
    ]);
  });
});

// The real PowerShell, only on Windows: the scripts the agent sends hold `;` and `try`/`catch`, written the moment the
// host starts. They must run and answer (the old start-up mode never answered on some Windows builds).
describe.skipIf(process.platform !== 'win32')(
  'the real PowerShell host',
  () => {
    it('answers a script with semicolons and try/catch sent at start-up, and a second one after it', async () => {
      const host = new PowerShellHost();
      try {
        const first = await host.run({ id: 'semi', body: "1 + 1; 'x'" });
        expect(first).toEqual({ ok: true, json: [2, 'x'] });
        const second = await host.run({ id: 'again', body: '@{ a = 1 }' });
        expect(second).toEqual({ ok: true, json: { a: 1 } });
      } finally {
        host.close();
      }
    }, 60_000);
  },
);
