// The enrollment client (E6-9): the arguments, the three ways the token reaches the agent, and the `enroll` command with
// a fake API and a fake store. What matters most: the token is never a command-line value, never printed or logged,
// the credential is stored BEFORE success is reported, and a stored-nothing failure tells the operator what to do.
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretString } from '../transport/credentials.js';
import type { AnonymousPoster } from '../transport/client.js';
import type { TransportOutcome } from '../transport/classify.js';
import { CredentialStoreError } from '../credentials/types.js';
import type {
  CredentialStore,
  StoredCredential,
} from '../credentials/types.js';
import { parseEnrollArgs } from './args.js';
import { runEnroll } from './enroll.js';
import type { EnrollDeps } from './enroll.js';
import { TokenInputError, readEnrollmentToken } from './token-input.js';
import type { TokenTerminal } from './token-input.js';

const TOKEN = `smdt_${'T'.repeat(43)}`;
const CREDENTIAL = `smdc_${'C'.repeat(43)}`;
const AGENT_ID = 'b1000000-0000-4000-8000-000000000001';

describe('enroll arguments', () => {
  it('prompts by default and accepts a token file or standard input', () => {
    expect(parseEnrollArgs([])).toEqual({
      ok: true,
      source: { kind: 'prompt' },
      replace: false,
    });
    expect(parseEnrollArgs(['--token-stdin', '--replace'])).toEqual({
      ok: true,
      source: { kind: 'stdin' },
      replace: true,
    });
    expect(parseEnrollArgs(['--token-file', '/etc/smd/token'])).toEqual({
      ok: true,
      source: { kind: 'file', path: '/etc/smd/token' },
      replace: false,
    });
  });

  it('refuses a token on the command line without echoing it', () => {
    for (const args of [
      [TOKEN],
      ['--token', TOKEN],
      [`--token=${TOKEN}`],
      ['--token-file'],
      ['--token-file', '--replace'],
      ['--token-stdin', '--token-file', 'x'],
      ['--unknown'],
    ]) {
      const result = parseEnrollArgs(args);
      expect(result.ok, args.join(' ')).toBe(false);
      if (!result.ok) expect(result.message).not.toContain(TOKEN);
    }
  });
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

function terminal(keys: string[], tty = true) {
  let listener: ((chunk: Buffer) => void) | undefined;
  const written: string[] = [];
  const raw: boolean[] = [];
  const term: TokenTerminal = {
    isTTY: tty,
    setRawMode: (enabled) => void raw.push(enabled),
    on: (_event, fn) => {
      listener = fn;
      // Type the keys after the listener is attached.
      queueMicrotask(() => {
        for (const key of keys) listener?.(Buffer.from(key));
      });
    },
    off: () => {
      listener = undefined;
    },
    resume: () => undefined,
    pause: () => undefined,
  };
  return {
    term,
    written,
    raw,
    write: (text: string) => void written.push(text),
  };
}

const noStdin = (async function* () {
  // an empty stream
})() as AsyncIterable<Buffer> & { isTTY?: boolean };

describe('reading the token', () => {
  it('prompts without echo, supports backspace, and restores the terminal', async () => {
    const t = terminal([`${TOKEN}x`, '\u007f', '\r']);
    const secret = await readEnrollmentToken(
      { kind: 'prompt' },
      { terminal: t.term, stdin: noStdin, write: t.write },
    );
    expect(secret.reveal()).toBe(TOKEN);
    expect(t.raw).toEqual([true, false]);
    // Only the prompt and a newline were written: the typed token was never echoed.
    expect(t.written.join('')).not.toContain('smdt_');
  });

  it('cancels on Ctrl+C and refuses without a terminal', async () => {
    const t = terminal(['abc', '\u0003']);
    await expect(
      readEnrollmentToken(
        { kind: 'prompt' },
        { terminal: t.term, stdin: noStdin, write: t.write },
      ),
    ).rejects.toBeInstanceOf(TokenInputError);
    const none = terminal([], false);
    await expect(
      readEnrollmentToken(
        { kind: 'prompt' },
        { terminal: none.term, stdin: noStdin, write: none.write },
      ),
    ).rejects.toMatchObject({ code: 'no_terminal' });
  });

  it('reads standard input, trims it, and refuses a terminal or junk', async () => {
    const piped = (async function* () {
      yield Buffer.from(`${TOKEN}\n`);
    })() as AsyncIterable<Buffer> & { isTTY?: boolean };
    const t = terminal([]);
    expect(
      (
        await readEnrollmentToken(
          { kind: 'stdin' },
          { terminal: t.term, stdin: piped, write: t.write },
        )
      ).reveal(),
    ).toBe(TOKEN);
    const tty = Object.assign(noStdin, { isTTY: true });
    await expect(
      readEnrollmentToken(
        { kind: 'stdin' },
        { terminal: t.term, stdin: tty, write: t.write },
      ),
    ).rejects.toMatchObject({ code: 'no_terminal' });
    const junk = (async function* () {
      yield Buffer.from('hello world, not a token');
    })() as AsyncIterable<Buffer> & { isTTY?: boolean };
    try {
      await readEnrollmentToken(
        { kind: 'stdin' },
        { terminal: t.term, stdin: junk, write: t.write },
      );
      expect.unreachable();
    } catch (error) {
      expect((error as TokenInputError).code).toBe('invalid_token');
      expect((error as Error).message).not.toContain('hello');
    }
  });

  it('reads a token file, and (where modes exist) refuses one that group or others can read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'smd-token-'));
    dirs.push(dir);
    const file = join(dir, 'token');
    await writeFile(file, `${TOKEN}\n`, { mode: 0o600 });
    const t = terminal([]);
    const deps = { terminal: t.term, stdin: noStdin, write: t.write };
    expect(
      (await readEnrollmentToken({ kind: 'file', path: file }, deps)).reveal(),
    ).toBe(TOKEN);
    if (process.platform !== 'win32') {
      await chmod(file, 0o644);
      try {
        await readEnrollmentToken({ kind: 'file', path: file }, deps);
        expect.unreachable();
      } catch (error) {
        expect((error as TokenInputError).code).toBe('insecure_file');
        expect((error as Error).message).toContain(file);
        expect((error as Error).message).not.toContain('smdt_');
      }
    }
    await expect(
      readEnrollmentToken({ kind: 'file', path: join(dir, 'missing') }, deps),
    ).rejects.toMatchObject({ code: 'unreadable' });
    await writeFile(join(dir, 'junk'), 'not a token', { mode: 0o600 });
    await expect(
      readEnrollmentToken({ kind: 'file', path: join(dir, 'junk') }, deps),
    ).rejects.toMatchObject({ code: 'invalid_token' });
  });
});

// ---------------------------------------------------------------------------------------------------------------

function memoryStore(
  options: { failWrite?: boolean; existing?: StoredCredential } = {},
) {
  const events: string[] = [];
  const store: CredentialStore & { saved: StoredCredential | null } = {
    kind: 'memory',
    writable: true,
    saved: options.existing ?? null,
    readCurrent: () => Promise.resolve(store.saved),
    readNext: () => Promise.resolve(null),
    writeCurrent: (c) => {
      events.push('stored');
      if (options.failWrite) {
        return Promise.reject(
          new CredentialStoreError(
            'unavailable',
            'DPAPI could not protect the credential',
          ),
        );
      }
      store.saved = c;
      return Promise.resolve();
    },
    writeNext: () => Promise.resolve(),
    promoteNext: () => Promise.resolve(),
    discardNext: () => Promise.resolve(),
  };
  return { store, events };
}

const ENROLLED = {
  agent_id: AGENT_ID,
  credential: CREDENTIAL,
  machine_ip: '10.20.0.9',
  server_time: '2026-12-05T10:00:00.000Z',
  config_version: 1,
  config: {},
};

function rig(
  outcome: TransportOutcome<unknown>,
  options: {
    failWrite?: boolean;
    existing?: StoredCredential;
    replace?: boolean;
    ip?: 'none';
  } = {},
) {
  const memory = memoryStore(options);
  const lines: string[] = [];
  const bodies: string[] = [];
  const calls: string[] = [];
  const poster: AnonymousPoster = {
    postAnonymous: (path, body) => {
      calls.push(path);
      bodies.push(body);
      return Promise.resolve(outcome as never);
    },
  };
  const deps: EnrollDeps = {
    poster,
    store: memory.store,
    readToken: () => {
      calls.push('read_token');
      return Promise.resolve(new SecretString(TOKEN));
    },
    detectIp: () =>
      Promise.resolve(
        options.ip === 'none'
          ? { ok: false as const, reason: 'no default route' }
          : { ok: true as const, ipv4: '10.20.0.9' },
      ),
    agentVersion: '1.2.3',
    osFamily: 'linux',
    ...(options.replace === undefined ? {} : { replace: options.replace }),
    host: () => ({
      hostname: 'lab-host',
      arch: 'x64',
      cpu_logical_cores: 4,
      ram_total_bytes: 8_000_000_000,
    }),
    out: (line) => {
      lines.push(line);
      memory.events.push(`out:${line.slice(0, 8)}`);
    },
  };
  return { deps, lines, bodies, calls, memory };
}

const success = (data: unknown): TransportOutcome<unknown> => ({
  kind: 'success',
  status: 201,
  data,
  requestId: 'r1',
});
const retry = (
  code: string,
  reason = 'unexpected_response',
): TransportOutcome<unknown> =>
  ({ kind: 'retry', reason, requestId: 'r1', status: 409, code }) as never;

describe('the enroll command', () => {
  it('sends the token in the body once, stores the credential FIRST, then reports without any secret', async () => {
    const r = rig(success(ENROLLED));
    expect(await runEnroll(r.deps)).toBe(0);
    expect(r.calls).toEqual(
      ['detect', 'read_token', '/api/v1/agent/enroll'].filter(
        (c) => c !== 'detect',
      ),
    );
    const body = JSON.parse(r.bodies[0] as string) as Record<string, unknown>;
    expect(body).toMatchObject({
      enrollment_token: TOKEN,
      reported_ip: '10.20.0.9',
      agent_version: '1.2.3',
      os_family: 'linux',
      hostname: 'lab-host',
      cpu_logical_cores: 4,
    });
    expect(r.memory.store.saved?.secret.reveal()).toBe(CREDENTIAL);
    expect(r.memory.store.saved?.agentId).toBe(AGENT_ID);
    // Stored before the success line.
    expect(r.memory.events.indexOf('stored')).toBeLessThan(
      r.memory.events.findIndex((e) => e.startsWith('out:Enrolled')),
    );
    const output = r.lines.join('\n');
    expect(output).toContain(AGENT_ID);
    expect(output).toContain('10.20.0.9');
    expect(output).not.toContain(TOKEN);
    expect(output).not.toContain(CREDENTIAL);
    expect(output).not.toContain('smdc_');
  });

  it('keeps nothing of the host except the display metadata it allows', async () => {
    const r = rig(success(ENROLLED));
    r.deps = {
      ...r.deps,
      host: () => ({
        hostname: 'h',
        arch: 'x64',
        machine_id: 'must-not-be-sent',
        mac: '00:11',
      }),
    };
    await runEnroll(r.deps);
    const body = JSON.parse(r.bodies[0] as string) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      [
        'agent_version',
        'arch',
        'enrollment_token',
        'hostname',
        'os_family',
        'reported_ip',
      ].sort(),
    );
  });

  it('tells the operator how to recover when the server issued a credential that could not be stored', async () => {
    const r = rig(success(ENROLLED), { failWrite: true });
    expect(await runEnroll(r.deps)).toBe(3);
    const output = r.lines.join('\n');
    expect(output).toContain(AGENT_ID);
    expect(output).toMatch(/revoke agent .* and issue a new token/);
    expect(output).not.toContain(CREDENTIAL);
    expect(output).not.toContain('Enrolled.');
    expect(r.memory.store.saved).toBeNull();
  });

  it('does not enroll a host that already has a credential unless asked, and does not even read the token', async () => {
    const existing = {
      agentId: AGENT_ID,
      secret: new SecretString(CREDENTIAL),
    };
    const refused = rig(success(ENROLLED), { existing });
    expect(await runEnroll(refused.deps)).toBe(2);
    expect(refused.calls).toEqual([]);
    const replaced = rig(success(ENROLLED), { existing, replace: true });
    expect(await runEnroll(replaced.deps)).toBe(0);
  });

  it('needs a detected IPv4 before it asks for the token', async () => {
    const r = rig(success(ENROLLED), { ip: 'none' });
    expect(await runEnroll(r.deps)).toBe(1);
    expect(r.calls).toEqual([]);
    expect(r.lines.join('\n')).toContain('no default route');
  });

  it('stops without a request when the token cannot be read', async () => {
    const r = rig(success(ENROLLED));
    r.deps = {
      ...r.deps,
      readToken: () =>
        Promise.reject(
          new TokenInputError(
            'invalid_token',
            'That is not an enrollment token',
          ),
        ),
    };
    expect(await runEnroll(r.deps)).toBe(1);
    expect(r.calls).toEqual([]);
  });

  it.each([
    [
      'enrollment_token_invalid',
      retry('enrollment_token_invalid'),
      /does not know this token/,
    ],
    ['enrollment_token_used', retry('enrollment_token_used'), /already used/],
    [
      'enrollment_token_expired',
      retry('enrollment_token_expired'),
      /expired or was revoked/,
    ],
    [
      'ip_not_allowed',
      {
        kind: 'paused',
        reason: 'ip_not_allowed',
        requestId: 'r',
        code: 'ip_not_allowed',
      } as TransportOutcome<unknown>,
      /outside the network/,
    ],
    [
      'ip_already_claimed',
      {
        kind: 'paused',
        reason: 'ip_already_claimed',
        requestId: 'r',
        code: 'ip_already_claimed',
      } as TransportOutcome<unknown>,
      /already holds this machine address/,
    ],
  ])('explains %s and stores nothing', async (_name, outcome, message) => {
    const r = rig(outcome);
    expect(await runEnroll(r.deps)).toBe(1);
    expect(r.lines.join('\n')).toMatch(message);
    expect(r.memory.store.saved).toBeNull();
    expect(r.lines.join('\n')).not.toContain(TOKEN);
  });

  it('reports a throttle, an untrusted certificate and an unreachable server without storing anything', async () => {
    const throttled = rig({
      kind: 'retry',
      reason: 'rate_limited',
      requestId: 'r',
      retryAfterMs: 42_000,
    });
    await runEnroll(throttled.deps);
    expect(throttled.lines.join('\n')).toMatch(
      /limiting enrollment attempts. Try again in 42 seconds/,
    );
    const tls = rig({ kind: 'retry', reason: 'tls', requestId: 'r' });
    await runEnroll(tls.deps);
    expect(tls.lines.join('\n')).toMatch(/not trusted/);
    const down = rig({ kind: 'retry', reason: 'network', requestId: 'r' });
    expect(await runEnroll(down.deps)).toBe(1);
    expect(down.lines.join('\n')).toMatch(/token may still be valid/);
    for (const r of [throttled, tls, down])
      expect(r.memory.store.saved).toBeNull();
  });
});
