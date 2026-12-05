// Credential storage that does not depend on the platform (E6-8): the file format, read-only sources, the layering,
// the DPAPI store with a fake DPAPI, the PowerShell adapter, the allow-listed commands, the holder and the choice of
// store. The Linux file modes are in file-store.test.ts and real DPAPI in windows-dpapi.test.ts.
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACL_PRINCIPALS,
  dpapiCommand,
  icaclsRestrictCommand,
} from '../collectors/commands.js';
import { SecretString } from '../transport/credentials.js';
import { CredentialHolder, newCredentialSecret } from './holder.js';
import { createPowerShellDpapi } from './powershell-dpapi.js';
import {
  LayeredCredentialStore,
  ReadOnlyFileSource,
} from './readonly-store.js';
import { createCredentialStore } from './select.js';
import {
  CredentialStoreError,
  isCredentialShape,
  parseCredential,
  serializeCredential,
} from './types.js';
import type { CredentialStore, StoredCredential } from './types.js';
import { DpapiCredentialStore } from './windows-store.js';

const AGENT_ID = 'b1000000-0000-4000-8000-000000000001';
const SECRET = `smdc_${'A'.repeat(43)}`;
const OTHER_SECRET = `smdc_${'B'.repeat(43)}`;
const credential = (secret = SECRET, agentId = AGENT_ID): StoredCredential => ({
  agentId,
  secret: new SecretString(secret),
});

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'smd-cred-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('the credential file format', () => {
  it('round-trips and never prints the secret through the wrapper', () => {
    const text = serializeCredential(credential());
    const parsed = parseCredential(text, 'x');
    expect(parsed.agentId).toBe(AGENT_ID);
    expect(parsed.secret.reveal()).toBe(SECRET);
    expect(`${parsed.secret}`).not.toContain(SECRET);
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
  });

  it('refuses anything that is not a credential without echoing it', () => {
    const bad = [
      '',
      'not json',
      '[]',
      'null',
      JSON.stringify({ v: 2, agent_id: AGENT_ID, credential: SECRET }),
      JSON.stringify({ v: 1, agent_id: 'nope', credential: SECRET }),
      JSON.stringify({ v: 1, agent_id: AGENT_ID, credential: 'smdc_short' }),
      JSON.stringify({
        v: 1,
        agent_id: AGENT_ID,
        credential: SECRET.replace('smdc_', 'smdt_'),
      }),
    ];
    for (const text of bad) {
      try {
        parseCredential(text, '/etc/x');
        expect.unreachable(text);
      } catch (error) {
        expect(error).toBeInstanceOf(CredentialStoreError);
        expect((error as CredentialStoreError).code).toBe('corrupt');
        expect((error as Error).message).not.toContain('smdc_');
      }
    }
    expect(isCredentialShape(SECRET)).toBe(true);
    expect(isCredentialShape(`${SECRET}x`)).toBe(false);
  });
});

describe('read-only sources (systemd credentials, Docker secrets)', () => {
  it('read a credential file, report nothing when it is absent, and never write', async () => {
    const dir = await tempDir();
    const file = join(dir, 'smd-agent-credential');
    const source = new ReadOnlyFileSource('systemd', file);
    expect(await source.readCurrent()).toBeNull();
    await writeFile(file, serializeCredential(credential()));
    expect((await source.readCurrent())?.secret.reveal()).toBe(SECRET);
    expect(source.writable).toBe(false);
    await expect(source.writeCurrent()).rejects.toMatchObject({
      code: 'read_only',
    });
    await expect(source.promoteNext()).rejects.toMatchObject({
      code: 'read_only',
    });
    expect(await source.readNext()).toBeNull();
  });

  it('refuse a directory, an oversized file and garbage', async () => {
    const dir = await tempDir();
    await expect(
      new ReadOnlyFileSource('docker-secret', dir).readCurrent(),
    ).rejects.toBeInstanceOf(CredentialStoreError);
    const big = join(dir, 'big');
    await writeFile(big, 'x'.repeat(10_000));
    await expect(
      new ReadOnlyFileSource('docker-secret', big).readCurrent(),
    ).rejects.toMatchObject({
      code: 'corrupt',
    });
  });
});

/** A writable in-memory store for the layering tests. */
function memoryStore(kind = 'memory'): CredentialStore & {
  current: StoredCredential | null;
  next: StoredCredential | null;
} {
  const store = {
    kind,
    writable: true,
    current: null as StoredCredential | null,
    next: null as StoredCredential | null,
    readCurrent: () => Promise.resolve(store.current),
    readNext: () => Promise.resolve(store.next),
    writeCurrent: (c: StoredCredential) => {
      store.current = c;
      return Promise.resolve();
    },
    writeNext: (c: StoredCredential) => {
      store.next = c;
      return Promise.resolve();
    },
    promoteNext: () => {
      if (store.next !== null) store.current = store.next;
      store.next = null;
      return Promise.resolve();
    },
    discardNext: () => {
      store.next = null;
      return Promise.resolve();
    },
  };
  return store;
}

describe('the layered store', () => {
  it('prefers what the agent wrote over a mounted credential, and rotates from a read-only origin', async () => {
    const dir = await tempDir();
    const mounted = join(dir, 'mounted');
    await writeFile(mounted, serializeCredential(credential(SECRET)));
    const primary = memoryStore('file');
    const layered = new LayeredCredentialStore(primary, [
      new ReadOnlyFileSource('docker-secret', mounted),
    ]);
    expect(layered.kind).toBe('file+docker-secret');
    expect((await layered.readCurrent())?.secret.reveal()).toBe(SECRET);
    // A rotation saves the pending credential in the writable store and promotes it there.
    await layered.writeNext(credential(OTHER_SECRET));
    await layered.promoteNext();
    expect((await layered.readCurrent())?.secret.reveal()).toBe(OTHER_SECRET);
    expect(await layered.readNext()).toBeNull();
  });

  it('works read only without a writable store and says so when asked to write', async () => {
    const dir = await tempDir();
    const mounted = join(dir, 'mounted');
    await writeFile(mounted, serializeCredential(credential()));
    const layered = new LayeredCredentialStore(null, [
      new ReadOnlyFileSource('docker-secret', mounted),
    ]);
    expect(layered.writable).toBe(false);
    expect((await layered.readCurrent())?.agentId).toBe(AGENT_ID);
    await expect(layered.writeCurrent(credential())).rejects.toMatchObject({
      code: 'read_only',
    });
    expect(() => layered.discardNext()).not.toThrow();
  });
});

// A reversible stand-in for DPAPI: it cannot show the plain text unless it is asked to open it.
function fakeDpapi(
  options: { failProtect?: boolean; failUnprotect?: boolean } = {},
) {
  const calls: Array<{ op: string; input: string }> = [];
  return {
    calls,
    protect: (plain: string): Promise<string> => {
      calls.push({ op: 'protect', input: plain });
      if (options.failProtect) return Promise.reject(new Error('no dpapi'));
      return Promise.resolve(
        Buffer.from(`PROTECTED:${plain}`.split('').reverse().join('')).toString(
          'base64',
        ),
      );
    },
    unprotect: (b64: string): Promise<string> => {
      calls.push({ op: 'unprotect', input: b64 });
      if (options.failUnprotect)
        return Promise.reject(new Error('wrong account'));
      const reversed = Buffer.from(b64, 'base64')
        .toString()
        .split('')
        .reverse()
        .join('');
      return Promise.resolve(reversed.replace(/^PROTECTED:/, ''));
    },
  };
}

describe('the Windows DPAPI store', () => {
  it('writes only protected bytes, restricts the directory first, and round-trips', async () => {
    const dir = join(await tempDir(), 'credentials');
    const restricted: string[] = [];
    const dpapi = fakeDpapi();
    const store = new DpapiCredentialStore({
      directory: dir,
      dpapi,
      restrictDirectory: (d) => {
        restricted.push(d);
        return Promise.resolve();
      },
    });
    expect(await store.readCurrent()).toBeNull();
    await store.writeCurrent(credential());
    expect(restricted).toEqual([dir]);
    for (const name of await readdir(dir)) {
      const content = await readFile(join(dir, name), 'utf8');
      expect(content).not.toContain(SECRET);
      expect(content).not.toContain('smdc_');
      expect(content).not.toContain(AGENT_ID);
    }
    expect((await store.readCurrent())?.secret.reveal()).toBe(SECRET);
    // Rotation: the pending credential is a separate protected file, then promoted.
    await store.writeNext(credential(OTHER_SECRET));
    expect((await store.readNext())?.secret.reveal()).toBe(OTHER_SECRET);
    expect((await store.readCurrent())?.secret.reveal()).toBe(SECRET);
    await store.promoteNext();
    expect((await store.readCurrent())?.secret.reveal()).toBe(OTHER_SECRET);
    expect(await store.readNext()).toBeNull();
    await store.writeNext(credential());
    await store.discardNext();
    expect(await store.readNext()).toBeNull();
  });

  it('refuses to store anything when the directory cannot be restricted (no weaker fallback)', async () => {
    const dir = join(await tempDir(), 'credentials');
    const store = new DpapiCredentialStore({
      directory: dir,
      dpapi: fakeDpapi(),
      restrictDirectory: () => Promise.reject(new Error('icacls failed')),
    });
    await expect(store.writeCurrent(credential())).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(await readdir(dir)).toEqual([]);
  });

  it('refuses to store anything when DPAPI is unavailable, and never writes a plain file', async () => {
    const dir = join(await tempDir(), 'credentials');
    const store = new DpapiCredentialStore({
      directory: dir,
      dpapi: fakeDpapi({ failProtect: true }),
      restrictDirectory: () => Promise.resolve(),
    });
    await expect(store.writeCurrent(credential())).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(await readdir(dir)).toEqual([]);
  });

  it('says so, without the content, when a file was protected by another account', async () => {
    const dir = join(await tempDir(), 'credentials');
    const writer = new DpapiCredentialStore({
      directory: dir,
      dpapi: fakeDpapi(),
      restrictDirectory: () => Promise.resolve(),
    });
    await writer.writeCurrent(credential());
    const reader = new DpapiCredentialStore({
      directory: dir,
      dpapi: fakeDpapi({ failUnprotect: true }),
      restrictDirectory: () => Promise.resolve(),
    });
    try {
      await reader.readCurrent();
      expect.unreachable();
    } catch (error) {
      expect((error as CredentialStoreError).code).toBe('unavailable');
      expect((error as Error).message).not.toContain('smdc_');
    }
  });

  it('refuses a file that is not protected base64 (a plain credential left by hand is not trusted)', async () => {
    const dir = join(await tempDir(), 'credentials');
    const store = new DpapiCredentialStore({
      directory: dir,
      dpapi: fakeDpapi(),
      restrictDirectory: () => Promise.resolve(),
    });
    await store.writeCurrent(credential());
    await writeFile(
      join(dir, 'credential.dpapi'),
      serializeCredential(credential()),
    );
    await expect(store.readCurrent()).rejects.toMatchObject({
      code: 'corrupt',
    });
  });
});

describe('the PowerShell DPAPI adapter and the allow-listed commands', () => {
  it('sends the data on standard input as base64 and never in the arguments', async () => {
    const seen: Array<{ args: readonly string[]; input: string }> = [];
    const dpapi = createPowerShellDpapi((command, input) => {
      seen.push({ args: command.args, input });
      // Windows PowerShell may print progress records around the data.
      return Promise.resolve(
        `${Buffer.from('opaque-protected-bytes').toString('base64')}<Objs Version="1.1.0.1"></Objs>\r\n`,
      );
    });
    const protectedText = await dpapi.protect(
      serializeCredential(credential()),
    );
    expect(protectedText).toBe(
      Buffer.from('opaque-protected-bytes').toString('base64'),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.input).toBe(
      Buffer.from(serializeCredential(credential()), 'utf8').toString('base64'),
    );
    for (const arg of seen[0]?.args ?? []) {
      expect(arg).not.toContain(SECRET);
      expect(arg).not.toContain(seen[0]?.input ?? '');
    }
    expect(JSON.stringify(seen[0]?.args)).not.toContain('smdc_');
  });

  it('fails clearly when the command prints no data', async () => {
    const dpapi = createPowerShellDpapi(() => Promise.resolve('<Objs></Objs>'));
    await expect(dpapi.unprotect('AAAA')).rejects.toThrow();
  });

  it('uses a fixed encoded script with no parameter, and a fixed restricted ACL', () => {
    for (const mode of ['protect', 'unprotect'] as const) {
      const command = dpapiCommand(mode);
      expect(command.id).toBe('powershell-dpapi');
      expect(command.args.slice(0, 3)).toEqual([
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
      ]);
      const script = Buffer.from(command.args[3] as string, 'base64').toString(
        'utf16le',
      );
      expect(script).toContain('[Console]::In.ReadToEnd()');
      expect(script).toContain('CurrentUser');
      expect(script).not.toMatch(/MachineKey|LocalMachine/);
      expect(script).toContain(
        mode === 'protect' ? '::Protect(' : '::Unprotect(',
      );
    }
    const acl = icaclsRestrictCommand('C:\\ProgramData\\SmdAgent\\credentials');
    expect(acl.id).toBe('icacls');
    expect(acl.args).toContain('/inheritance:r');
    expect(acl.args.filter((a) => a.endsWith(':(OI)(CI)F'))).toHaveLength(
      ACL_PRINCIPALS.length,
    );
    // Only SYSTEM, Administrators and the owner: no Everyone, no Users, no Authenticated Users.
    expect(acl.args.join(' ')).not.toMatch(
      /S-1-1-0|S-1-5-32-545|S-1-5-11|Everyone|Users/,
    );
  });
});

describe('the credential holder', () => {
  it('serves the current credential, rotates through pending and promoted, and falls back', () => {
    const holder = new CredentialHolder(null);
    expect(holder.get()).toBeNull();
    expect(holder.enrolled).toBe(false);
    holder.setCurrent(credential(SECRET));
    expect(holder.get()?.secret.reveal()).toBe(SECRET);
    holder.setNext(credential(OTHER_SECRET));
    expect(holder.rotating).toBe(true);
    expect(holder.get()?.secret.reveal()).toBe(SECRET); // not used yet
    holder.switchToNext();
    expect(holder.get()?.secret.reveal()).toBe(OTHER_SECRET);
    holder.fallBack();
    expect(holder.get()?.secret.reveal()).toBe(SECRET);
    holder.switchToNext();
    holder.promote();
    expect(holder.get()?.secret.reveal()).toBe(OTHER_SECRET);
    expect(holder.rotating).toBe(false);
    expect(() => holder.switchToNext()).toThrow();
  });

  it('generates a credential in the shape the API accepts and never a repeat', () => {
    const a = newCredentialSecret(randomBytes).reveal();
    const b = newCredentialSecret(randomBytes).reveal();
    expect(isCredentialShape(a)).toBe(true);
    expect(a).not.toBe(b);
  });
});

describe('the choice of store', () => {
  it('is DPAPI on Windows and a layered file store on Linux, and nothing elsewhere', () => {
    expect(createCredentialStore('win32', {}).kind).toBe('dpapi');
    expect(createCredentialStore('linux', {}).kind).toBe('file+docker-secret');
    expect(
      createCredentialStore('linux', {
        CREDENTIALS_DIRECTORY: '/run/credentials/smd-agent.service',
      }).kind,
    ).toBe('file+systemd+docker-secret');
    expect(() => createCredentialStore('darwin', {})).toThrow(
      CredentialStoreError,
    );
  });
});
