// The agent's side of the two-phase credential rotation (E6-9): the secret is saved before its hash leaves the process,
// the new credential is used only after the server accepted its hash, the first success promotes it, and every failure
// path keeps the agent able to authenticate. The server is simulated with the same rules as the real one
// (docs/security/enrollment-credentials-design.md 4.5): current or pending accepted, first use of pending promotes.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Poster } from '../transport/client.js';
import type { TransportOutcome } from '../transport/classify.js';
import { SecretString } from '../transport/credentials.js';
import { CredentialHolder } from './holder.js';
import { RotationManager } from './rotation.js';
import type { CredentialStore, StoredCredential } from './types.js';

const AGENT_ID = 'b1000000-0000-4000-8000-000000000001';
const OLD = `smdc_${'O'.repeat(43)}`;
const sha = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');
const stored = (secret: string): StoredCredential => ({
  agentId: AGENT_ID,
  secret: new SecretString(secret),
});

function memoryStore(
  options: { writable?: boolean; failWriteNext?: boolean } = {},
) {
  const log: string[] = [];
  const store: CredentialStore & {
    current: StoredCredential | null;
    next: StoredCredential | null;
  } = {
    kind: 'memory',
    writable: options.writable ?? true,
    current: stored(OLD),
    next: null,
    readCurrent: () => Promise.resolve(store.current),
    readNext: () => Promise.resolve(store.next),
    writeCurrent: (c) => {
      store.current = c;
      return Promise.resolve();
    },
    writeNext: (c) => {
      log.push('writeNext');
      if (options.failWriteNext) return Promise.reject(new Error('disk full'));
      store.next = c;
      return Promise.resolve();
    },
    promoteNext: () => {
      log.push('promoteNext');
      if (store.next !== null) store.current = store.next;
      store.next = null;
      return Promise.resolve();
    },
    discardNext: () => {
      log.push('discardNext');
      store.next = null;
      return Promise.resolve();
    },
  };
  return { store, log };
}

interface ServerState {
  current: string;
  next: string | null;
  requested: boolean;
  calls: string[];
  failRegistration: 'none' | 'network' | 'unrequested';
  /** The server forgot the pending credential (it expired). */
  forgetNext(): void;
}

function fakeServer(holder: CredentialHolder, order: string[]) {
  const state: ServerState = {
    current: sha(OLD),
    next: null,
    requested: true,
    calls: [],
    failRegistration: 'none',
    forgetNext() {
      state.next = null;
    },
  };
  const ok = (data: unknown): TransportOutcome<never> =>
    ({ kind: 'success', status: 200, data, requestId: 'r' }) as never;
  const invalid = (): TransportOutcome<never> =>
    ({
      kind: 'paused',
      reason: 'credential_invalid',
      requestId: 'r',
      code: 'credential_invalid',
    }) as never;
  const poster: Poster = {
    post: (path, body) => {
      const secret = holder.get()?.secret.reveal() ?? '';
      const presented = sha(secret);
      state.calls.push(
        `${path}:${presented === state.current ? 'current' : presented === state.next ? 'next' : 'unknown'}`,
      );
      if (path === '/api/v1/agent/credential/rotate') {
        order.push('register');
        if (state.failRegistration === 'network') {
          return Promise.resolve({
            kind: 'retry',
            reason: 'network',
            requestId: 'r',
          } as never);
        }
        if (state.failRegistration === 'unrequested' || !state.requested) {
          return Promise.resolve({
            kind: 'retry',
            reason: 'unexpected_response',
            requestId: 'r',
            status: 409,
            code: 'rotation_not_requested',
          } as never);
        }
        if (presented !== state.current) return Promise.resolve(invalid());
        state.next = (
          JSON.parse(body) as { new_credential_hash: string }
        ).new_credential_hash;
        return Promise.resolve(
          ok({ rotation_expires_at: '2026-12-05T10:10:00.000Z' }),
        );
      }
      if (presented === state.current)
        return Promise.resolve(ok({ fine: true }));
      if (state.next !== null && presented === state.next) {
        state.current = state.next;
        state.next = null;
        return Promise.resolve(ok({ fine: true }));
      }
      return Promise.resolve(invalid());
    },
  };
  return { state, poster };
}

function setup(options: { writable?: boolean; failWriteNext?: boolean } = {}) {
  const memory = memoryStore(options);
  const holder = new CredentialHolder(memory.store.current);
  const order: string[] = [];
  const server = fakeServer(holder, order);
  // The order of "saved" and "registered" is the whole point of the crash safety.
  const store = memory.store;
  const originalWriteNext = store.writeNext.bind(store);
  store.writeNext = async (c) => {
    await originalWriteNext(c);
    order.push('saved');
  };
  const lines: string[] = [];
  const logger = {
    log: (level: string, source: string, message: string, fields?: unknown) =>
      void lines.push(JSON.stringify({ level, source, message, fields })),
  };
  const manager = new RotationManager({
    store,
    holder,
    poster: server.poster,
    logger: logger as never,
    random: (n) => Buffer.alloc(n, 7),
  });
  const decorated = manager.decorate(server.poster);
  return { ...memory, manager, holder, server, decorated, order, lines };
}

const data = (poster: Poster) =>
  poster.post('/api/v1/agent/metrics', '{}', {
    parse: (v: unknown) => v,
  } as never);

describe('a rotation the admin asked for', () => {
  it('saves the new secret BEFORE registering its hash, registers only the hash, then uses and promotes it', async () => {
    const t = setup();
    await t.manager.onRotateRequested();
    expect(t.order).toEqual(['saved', 'register']);
    const next = t.store.next?.secret.reveal() as string;
    expect(next).toMatch(/^smdc_[A-Za-z0-9_-]{43}$/);
    // The server received the hash, never the secret; the registration itself used the OLD credential.
    expect(t.server.state.next).toBe(sha(next));
    expect(t.server.state.calls).toEqual([
      '/api/v1/agent/credential/rotate:current',
    ]);
    expect(JSON.stringify(t.lines)).not.toContain(next);
    expect(JSON.stringify(t.lines)).not.toContain(OLD);

    // From now on requests carry the new credential; the first success promotes it.
    expect(t.holder.get()?.secret.reveal()).toBe(next);
    expect((await data(t.decorated)).kind).toBe('success');
    expect(t.server.state.current).toBe(sha(next));
    expect(t.store.current?.secret.reveal()).toBe(next);
    expect(t.store.next).toBeNull();
    expect(t.holder.rotating).toBe(false);
    expect(t.holder.get()?.secret.reveal()).toBe(next);
    // The old credential is gone from everywhere the agent keeps it.
    expect(JSON.stringify(t.store)).not.toContain(OLD);
  });

  it('does not register anything when the new secret could not be saved', async () => {
    const t = setup({ failWriteNext: true });
    await t.manager.onRotateRequested();
    expect(t.server.state.calls).toEqual([]);
    expect(t.holder.rotating).toBe(false);
    expect(t.holder.get()?.secret.reveal()).toBe(OLD);
  });

  it('does one rotation at a time and ignores a request while the new credential is in use', async () => {
    const t = setup();
    await Promise.all([
      t.manager.onRotateRequested(),
      t.manager.onRotateRequested(),
      t.manager.onRotateRequested(),
    ]);
    expect(
      t.server.state.calls.filter((c) => c.includes('/rotate')),
    ).toHaveLength(1);
    await t.manager.onRotateRequested();
    expect(
      t.server.state.calls.filter((c) => c.includes('/rotate')),
    ).toHaveLength(1);
  });

  it('keeps the pending credential after a failed registration and repeats it with the SAME hash', async () => {
    const t = setup();
    t.server.state.failRegistration = 'network';
    await t.manager.onRotateRequested();
    const pending = t.store.next?.secret.reveal() as string;
    expect(t.holder.switchedToNext).toBe(false);
    expect(t.holder.get()?.secret.reveal()).toBe(OLD);
    t.server.state.failRegistration = 'none';
    await t.manager.onRotateRequested();
    expect(t.store.next?.secret.reveal()).toBe(pending); // not regenerated
    expect(t.server.state.next).toBe(sha(pending));
    expect(t.holder.switchedToNext).toBe(true);
  });

  it('discards the pending credential when the server says nobody asked', async () => {
    const t = setup();
    t.server.state.failRegistration = 'unrequested';
    await t.manager.onRotateRequested();
    expect(t.store.next).toBeNull();
    expect(t.holder.rotating).toBe(false);
    expect(t.holder.get()?.secret.reveal()).toBe(OLD);
  });
});

describe('when the server does not accept the new credential', () => {
  it('falls back to the old credential and registers the same hash again at the next request', async () => {
    const t = setup();
    await t.manager.onRotateRequested();
    const pending = t.store.next?.secret.reveal() as string;
    t.server.state.forgetNext(); // the pending credential expired on the server
    const refused = await data(t.decorated);
    expect(refused).toMatchObject({
      kind: 'paused',
      reason: 'credential_invalid',
    });
    expect(t.holder.get()?.secret.reveal()).toBe(OLD);
    expect(t.store.current?.secret.reveal()).toBe(OLD);
    expect((await data(t.decorated)).kind).toBe('success'); // the old one still works
    await t.manager.onRotateRequested();
    expect(t.server.state.next).toBe(sha(pending));
    expect((await data(t.decorated)).kind).toBe('success');
    expect(t.store.current?.secret.reveal()).toBe(pending);
  });

  it('retries once with the pending credential after a crash, because the server may have promoted it', async () => {
    const t = setup();
    // The crash happened after the server promoted the pending credential but before the agent noticed.
    const secret = `smdc_${'N'.repeat(43)}`;
    t.store.next = stored(secret);
    t.server.state.current = sha(secret);
    await t.manager.recover();
    expect(t.holder.rotating).toBe(true);
    expect(t.holder.get()?.secret.reveal()).toBe(OLD);
    const outcome = await data(t.decorated);
    expect(outcome.kind).toBe('success');
    expect(t.server.state.calls).toEqual([
      '/api/v1/agent/metrics:unknown',
      '/api/v1/agent/metrics:current',
    ]);
    expect(t.store.current?.secret.reveal()).toBe(secret);
    expect(t.store.next).toBeNull();
  });

  it('retries only once: a pending credential that is not accepted is dropped back to the old one', async () => {
    const t = setup();
    t.store.next = stored(`smdc_${'X'.repeat(43)}`);
    t.server.state.current = sha(`smdc_${'Z'.repeat(43)}`); // neither is accepted
    await t.manager.recover();
    const outcome = await data(t.decorated);
    expect(outcome).toMatchObject({
      kind: 'paused',
      reason: 'credential_invalid',
    });
    expect(t.server.state.calls).toHaveLength(2);
    expect(t.holder.switchedToNext).toBe(false);
  });
});

describe('a store that cannot be written (a Docker secret)', () => {
  it('never generates or registers anything and says so once', async () => {
    const t = setup({ writable: false });
    await t.manager.onRotateRequested();
    await t.manager.onRotateRequested();
    expect(t.server.state.calls).toEqual([]);
    expect(t.holder.rotating).toBe(false);
    expect(t.log).toEqual([]);
    expect(t.lines.filter((l) => l.includes('read only'))).toHaveLength(1);
  });
});
