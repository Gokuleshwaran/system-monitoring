// Real DPAPI and a real restricted directory on Windows (E6-8). Runs only on Windows (the Windows CI job). The
// credential must round-trip, the file on disk must be unreadable without DPAPI, and the directory ACL must be applied.
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretString } from '../transport/credentials.js';
import {
  createIcaclsRestrict,
  createPowerShellDpapi,
} from './powershell-dpapi.js';
import { DpapiCredentialStore } from './windows-store.js';

const SECRET = `smdc_${'Q'.repeat(43)}`;
const AGENT_ID = 'b1000000-0000-4000-8000-000000000002';
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'win32')('real DPAPI', () => {
  it('protects and unprotects through the allow-listed PowerShell', async () => {
    const dpapi = createPowerShellDpapi();
    const protectedText = await dpapi.protect('hello secret ✓');
    expect(protectedText).not.toContain('hello');
    expect(await dpapi.unprotect(protectedText)).toBe('hello secret ✓');
  }, 60_000);

  it('stores a credential protected on disk in a restricted directory and reads it back', async () => {
    const root = await mkdtemp(join(tmpdir(), 'smd-dpapi-'));
    dirs.push(root);
    const directory = join(root, 'credentials');
    const store = new DpapiCredentialStore({
      directory,
      dpapi: createPowerShellDpapi(),
      restrictDirectory: createIcaclsRestrict(),
    });
    await store.writeCurrent({
      agentId: AGENT_ID,
      secret: new SecretString(SECRET),
    });
    const names = await readdir(directory);
    expect(names).toEqual(['credential.dpapi']);
    const onDisk = await readFile(join(directory, 'credential.dpapi'), 'utf8');
    expect(onDisk).not.toContain(SECRET);
    expect(onDisk).not.toContain(AGENT_ID);
    const back = await store.readCurrent();
    expect(back?.secret.reveal()).toBe(SECRET);
    expect(back?.agentId).toBe(AGENT_ID);
  }, 90_000);
});
