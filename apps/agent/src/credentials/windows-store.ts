// The Windows credential store (E6-8): the credential is protected with DPAPI, CurrentUser scope of the service
// account, and the protected bytes live in a directory whose ACL admits only SYSTEM, Administrators and the owner.
// DPAPI keeps the credential unreadable in a backup or a copy taken to another account or machine. There is no native
// module and no npm dependency: DPAPI is the .NET `ProtectedData` class, called through a fixed, encoded PowerShell
// script (collectors/commands.ts) that reads the data from STANDARD INPUT, so the secret is never on a command line.
// If DPAPI or the ACL cannot be applied the agent refuses to store or read: there is NO fallback to a plain file.
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CredentialStoreError,
  parseCredential,
  serializeCredential,
} from './types.js';
import type { CredentialStore, StoredCredential } from './types.js';

export const DPAPI_CURRENT_FILE = 'credential.dpapi';
export const DPAPI_NEXT_FILE = 'credential.next.dpapi';
const MAX_FILE_BYTES = 8192;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Protects and unprotects text with DPAPI. Both directions use base64 for the bytes. */
export interface Dpapi {
  /** Plain text in, base64 of the protected bytes out. */
  protect(plain: string): Promise<string>;
  /** Base64 of protected bytes in, the plain text out. */
  unprotect(protectedBase64: string): Promise<string>;
}

/** Restricts a directory to SYSTEM, Administrators and the owner (the fixed `icacls` call of the allow-list). */
export type RestrictDirectory = (directory: string) => Promise<void>;

export interface DpapiCredentialStoreOptions {
  readonly directory: string;
  readonly dpapi: Dpapi;
  readonly restrictDirectory: RestrictDirectory;
}

export class DpapiCredentialStore implements CredentialStore {
  readonly kind = 'dpapi';
  readonly writable = true;

  constructor(private readonly options: DpapiCredentialStoreOptions) {}

  private path(name: string): string {
    return join(this.options.directory, name);
  }

  private async ensureDirectory(): Promise<void> {
    await mkdir(this.options.directory, { recursive: true });
    try {
      await this.options.restrictDirectory(this.options.directory);
    } catch {
      throw new CredentialStoreError(
        'unavailable',
        `The access rights of ${this.options.directory} could not be restricted`,
      );
    }
  }

  private async readFile(name: string): Promise<StoredCredential | null> {
    const path = this.path(name);
    let text: string;
    try {
      text = await readFile(path, { encoding: 'utf8' });
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return null;
      throw new CredentialStoreError('unavailable', `${path} cannot be read`);
    }
    const trimmed = text.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_FILE_BYTES ||
      !BASE64.test(trimmed)
    ) {
      throw new CredentialStoreError(
        'corrupt',
        `${path} is not a protected credential file`,
      );
    }
    let plain: string;
    try {
      plain = await this.options.dpapi.unprotect(trimmed);
    } catch {
      // Another account or another machine, or DPAPI is unavailable: the credential cannot be opened here.
      throw new CredentialStoreError(
        'unavailable',
        `${path} cannot be unprotected by this account (DPAPI)`,
      );
    }
    return parseCredential(plain, path);
  }

  private async writeFile(
    name: string,
    credential: StoredCredential,
  ): Promise<void> {
    await this.ensureDirectory();
    let protectedBase64: string;
    try {
      protectedBase64 = await this.options.dpapi.protect(
        serializeCredential(credential),
      );
    } catch {
      throw new CredentialStoreError(
        'unavailable',
        'DPAPI could not protect the credential',
      );
    }
    if (!BASE64.test(protectedBase64)) {
      throw new CredentialStoreError(
        'unavailable',
        'DPAPI returned an unexpected result',
      );
    }
    const target = this.path(name);
    const temp = `${target}.${process.pid}.tmp`;
    const handle = await open(temp, 'wx');
    try {
      await handle.writeFile(protectedBase64, { encoding: 'utf8' });
      await handle.sync();
    } catch (error) {
      await handle.close();
      await unlink(temp).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  readCurrent(): Promise<StoredCredential | null> {
    return this.readFile(DPAPI_CURRENT_FILE);
  }

  readNext(): Promise<StoredCredential | null> {
    return this.readFile(DPAPI_NEXT_FILE);
  }

  writeCurrent(credential: StoredCredential): Promise<void> {
    return this.writeFile(DPAPI_CURRENT_FILE, credential);
  }

  writeNext(credential: StoredCredential): Promise<void> {
    return this.writeFile(DPAPI_NEXT_FILE, credential);
  }

  async promoteNext(): Promise<void> {
    const next = await this.readNext();
    if (next === null) return;
    await this.writeFile(DPAPI_CURRENT_FILE, next);
    await this.discardNext();
  }

  async discardNext(): Promise<void> {
    await unlink(this.path(DPAPI_NEXT_FILE)).catch((error: unknown) => {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    });
  }
}
