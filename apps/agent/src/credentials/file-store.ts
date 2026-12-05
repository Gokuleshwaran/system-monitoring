// The Linux credential store (E6-8): a file `credential.json` owned by the service user with mode 0600, in a
// directory with mode 0700. The agent REFUSES to start with a file or directory that group or others can reach,
// that is owned by someone else, or that is a symbolic link; the message names the path, never the content.
// Writes are atomic (a temporary file, fsync, rename), so a crash leaves the old credential or the new one.
import { constants } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CredentialStoreError,
  parseCredential,
  serializeCredential,
} from './types.js';
import type { CredentialStore, StoredCredential } from './types.js';

const MAX_FILE_BYTES = 4096;
export const CURRENT_FILE = 'credential.json';
export const NEXT_FILE = 'credential.next.json';

export interface FileCredentialStoreOptions {
  /** The directory that holds the files. Created with mode 0700 when absent. */
  readonly directory: string;
  /** The user that must own the files; defaults to the running user. Injectable for tests. */
  readonly uid?: number;
}

function currentUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new CredentialStoreError(
      'unavailable',
      'File permissions cannot be checked on this platform',
    );
  }
  return uid;
}

export class FileCredentialStore implements CredentialStore {
  readonly kind = 'file';
  readonly writable = true;
  constructor(private readonly options: FileCredentialStoreOptions) {}

  // Resolved when first needed, so that the store can be built (for example in tests) where file ownership does not exist.
  private get uid(): number {
    return this.options.uid ?? currentUid();
  }

  private path(name: string): string {
    return join(this.options.directory, name);
  }

  /** Creates the directory when needed and refuses one that others can reach. */
  private async ensureDirectory(): Promise<void> {
    const dir = this.options.directory;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await stat(dir);
    if (!info.isDirectory()) {
      throw new CredentialStoreError(
        'insecure_permissions',
        `${dir} is not a directory`,
      );
    }
    if (info.uid !== this.uid) {
      throw new CredentialStoreError(
        'insecure_permissions',
        `${dir} is owned by another user`,
      );
    }
    if ((info.mode & 0o077) !== 0) {
      throw new CredentialStoreError(
        'insecure_permissions',
        `${dir} can be accessed by group or others: set mode 0700`,
      );
    }
  }

  private async readFile(name: string): Promise<StoredCredential | null> {
    const path = this.path(name);
    let handle;
    try {
      // O_NOFOLLOW: a symbolic link planted in place of the file is refused, not followed.
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'ENOENT') return null;
      if (code === 'ELOOP') {
        throw new CredentialStoreError(
          'insecure_permissions',
          `${path} is a symbolic link`,
        );
      }
      throw new CredentialStoreError('unavailable', `${path} cannot be read`);
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new CredentialStoreError(
          'insecure_permissions',
          `${path} is not a regular file`,
        );
      }
      if (info.uid !== this.uid) {
        throw new CredentialStoreError(
          'insecure_permissions',
          `${path} is owned by another user`,
        );
      }
      if ((info.mode & 0o077) !== 0) {
        throw new CredentialStoreError(
          'insecure_permissions',
          `${path} can be read by group or others: set mode 0600`,
        );
      }
      if (info.size > MAX_FILE_BYTES) {
        throw new CredentialStoreError(
          'corrupt',
          `${path} is not a credential file`,
        );
      }
      return parseCredential(await handle.readFile({ encoding: 'utf8' }), path);
    } finally {
      await handle.close();
    }
  }

  private async writeFile(
    name: string,
    credential: StoredCredential,
  ): Promise<void> {
    await this.ensureDirectory();
    const target = this.path(name);
    const temp = `${target}.${process.pid}.tmp`;
    // `wx`: never write through an existing file or link; mode 0600 from the first byte.
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(serializeCredential(credential), {
        encoding: 'utf8',
      });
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
    // Make the rename itself durable (best effort: not every platform allows opening a directory).
    try {
      const dirHandle = await open(this.options.directory, 'r');
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    } catch {
      // ignore
    }
  }

  async readCurrent(): Promise<StoredCredential | null> {
    return this.readFile(CURRENT_FILE);
  }

  async readNext(): Promise<StoredCredential | null> {
    return this.readFile(NEXT_FILE);
  }

  async writeCurrent(credential: StoredCredential): Promise<void> {
    await this.writeFile(CURRENT_FILE, credential);
  }

  async writeNext(credential: StoredCredential): Promise<void> {
    await this.writeFile(NEXT_FILE, credential);
  }

  async promoteNext(): Promise<void> {
    const next = await this.readNext();
    if (next === null) return;
    // Current is replaced first (atomically), then the pending slot is cleared: a crash in between leaves the same
    // credential in both slots, which is harmless and cleaned up by the next promotion or discard.
    await this.writeFile(CURRENT_FILE, next);
    await this.discardNext();
  }

  async discardNext(): Promise<void> {
    await unlink(this.path(NEXT_FILE)).catch((error: unknown) => {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    });
  }
}
