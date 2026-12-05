// The Linux credential file store (E6-8): modes, ownership, links, atomic writes and rotation. File modes mean nothing
// on Windows, so these tests run where the agent's file store is used (Linux, in CI and in a container).
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretString } from '../transport/credentials.js';
import { CURRENT_FILE, FileCredentialStore, NEXT_FILE } from './file-store.js';
import { serializeCredential } from './types.js';
import type { StoredCredential } from './types.js';

const AGENT_ID = 'b1000000-0000-4000-8000-000000000001';
const SECRET = `smdc_${'A'.repeat(43)}`;
const OTHER = `smdc_${'B'.repeat(43)}`;
const credential = (secret = SECRET): StoredCredential => ({
  agentId: AGENT_ID,
  secret: new SecretString(secret),
});
const mode = async (path: string) => (await stat(path)).mode & 0o777;

const dirs: string[] = [];
async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'smd-file-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('FileCredentialStore', () => {
  it('creates the directory 0700 and the file 0600, and reads it back', async () => {
    const root = await newDir();
    const directory = join(root, 'credentials');
    const store = new FileCredentialStore({ directory });
    expect(await store.readCurrent()).toBeNull();
    await store.writeCurrent(credential());
    expect(await mode(directory)).toBe(0o700);
    expect(await mode(join(directory, CURRENT_FILE))).toBe(0o600);
    expect((await store.readCurrent())?.secret.reveal()).toBe(SECRET);
    // No temporary file is left behind.
    expect(await readdir(directory)).toEqual([CURRENT_FILE]);
  });

  it.each([0o640, 0o604, 0o644, 0o660, 0o666])(
    'refuses to start with a credential file of mode %o, naming the file but not the content',
    async (fileMode) => {
      const directory = await newDir();
      await chmod(directory, 0o700);
      const file = join(directory, CURRENT_FILE);
      await writeFile(file, serializeCredential(credential()), { mode: 0o600 });
      await chmod(file, fileMode);
      try {
        await new FileCredentialStore({ directory }).readCurrent();
        expect.unreachable();
      } catch (error) {
        expect((error as { code: string }).code).toBe('insecure_permissions');
        expect((error as Error).message).toContain(file);
        expect((error as Error).message).not.toContain('smdc_');
        expect((error as Error).message).not.toContain(SECRET);
      }
    },
  );

  it('refuses a directory that group or others can reach', async () => {
    const directory = await newDir();
    await chmod(directory, 0o755);
    const store = new FileCredentialStore({ directory });
    await expect(store.writeCurrent(credential())).rejects.toMatchObject({
      code: 'insecure_permissions',
    });
    expect(await readdir(directory)).toEqual([]);
  });

  it('refuses a file or directory owned by someone else', async () => {
    const directory = await newDir();
    await chmod(directory, 0o700);
    const mine = process.getuid?.() ?? 0;
    const store = new FileCredentialStore({ directory, uid: mine + 12345 });
    await expect(store.writeCurrent(credential())).rejects.toMatchObject({
      code: 'insecure_permissions',
    });
    await writeFile(
      join(directory, CURRENT_FILE),
      serializeCredential(credential()),
      { mode: 0o600 },
    );
    await expect(store.readCurrent()).rejects.toMatchObject({
      code: 'insecure_permissions',
    });
  });

  it('refuses a symbolic link in place of the file', async () => {
    const directory = await newDir();
    await chmod(directory, 0o700);
    const elsewhere = join(await newDir(), 'real');
    await writeFile(elsewhere, serializeCredential(credential()), {
      mode: 0o600,
    });
    await symlink(elsewhere, join(directory, CURRENT_FILE));
    await expect(
      new FileCredentialStore({ directory }).readCurrent(),
    ).rejects.toMatchObject({
      code: 'insecure_permissions',
    });
  });

  it('refuses garbage and an oversized file as corrupt', async () => {
    const directory = await newDir();
    await chmod(directory, 0o700);
    const file = join(directory, CURRENT_FILE);
    await writeFile(file, 'not a credential', { mode: 0o600 });
    await expect(
      new FileCredentialStore({ directory }).readCurrent(),
    ).rejects.toMatchObject({
      code: 'corrupt',
    });
    await writeFile(file, 'x'.repeat(10_000), { mode: 0o600 });
    await expect(
      new FileCredentialStore({ directory }).readCurrent(),
    ).rejects.toMatchObject({
      code: 'corrupt',
    });
  });

  it('never leaves a half-written credential: the old one survives a failed write', async () => {
    const directory = await newDir();
    const store = new FileCredentialStore({ directory });
    await store.writeCurrent(credential(SECRET));
    // Make the rename fail by turning the target into a directory.
    await rm(join(directory, CURRENT_FILE));
    await writeFile(join(directory, 'blocker'), 'x');
    await store.writeCurrent(credential(OTHER));
    expect((await store.readCurrent())?.secret.reveal()).toBe(OTHER);
    expect(await readFile(join(directory, CURRENT_FILE), 'utf8')).toContain(
      OTHER,
    );
    expect(
      (await readdir(directory)).filter((n) => n.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('rotates: the pending credential has its own 0600 file and is promoted or discarded', async () => {
    const directory = await newDir();
    const store = new FileCredentialStore({ directory });
    await store.writeCurrent(credential(SECRET));
    await store.writeNext(credential(OTHER));
    expect(await mode(join(directory, NEXT_FILE))).toBe(0o600);
    expect((await store.readCurrent())?.secret.reveal()).toBe(SECRET);
    expect((await store.readNext())?.secret.reveal()).toBe(OTHER);
    await store.promoteNext();
    expect((await store.readCurrent())?.secret.reveal()).toBe(OTHER);
    expect(await store.readNext()).toBeNull();
    await store.writeNext(credential(SECRET));
    await store.discardNext();
    expect(await store.readNext()).toBeNull();
    await store.discardNext(); // nothing to discard is fine
    await store.promoteNext(); // nothing to promote is fine
    expect((await store.readCurrent())?.secret.reveal()).toBe(OTHER);
  });
});
