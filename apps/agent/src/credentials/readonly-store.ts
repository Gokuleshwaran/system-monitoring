// Read-only credential sources (E6-8): a systemd credential (`LoadCredential=`, a file in $CREDENTIALS_DIRECTORY) and
// a Docker secret (a file under /run/secrets). The orchestrator creates and protects them (systemd credentials are
// mode 0400, Docker mounts secrets in a tmpfs), so the agent does not impose a file mode on them; it only reads a
// regular file of a sane size, in the same format the other stores use. It cannot write: a rotation keeps its
// pending credential in the writable store and, once promoted, that store takes precedence over this source.
import { open } from 'node:fs/promises';
import { CredentialStoreError, parseCredential } from './types.js';
import type { CredentialStore, StoredCredential } from './types.js';

const MAX_FILE_BYTES = 4096;

export class ReadOnlyFileSource implements CredentialStore {
  readonly writable = false;

  constructor(
    readonly kind: 'systemd' | 'docker-secret',
    private readonly file: string,
  ) {}

  async readCurrent(): Promise<StoredCredential | null> {
    let handle;
    try {
      handle = await open(this.file, 'r');
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return null;
      throw new CredentialStoreError(
        'unavailable',
        `${this.file} cannot be read`,
      );
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new CredentialStoreError(
          'corrupt',
          `${this.file} is not a credential file`,
        );
      }
      if (info.size > MAX_FILE_BYTES) {
        throw new CredentialStoreError(
          'corrupt',
          `${this.file} is not a credential file`,
        );
      }
      return parseCredential(
        await handle.readFile({ encoding: 'utf8' }),
        this.file,
      );
    } finally {
      await handle.close();
    }
  }

  readNext(): Promise<StoredCredential | null> {
    return Promise.resolve(null);
  }

  writeCurrent(): Promise<void> {
    return Promise.reject(
      new CredentialStoreError(
        'read_only',
        `${this.kind} credentials are read only`,
      ),
    );
  }

  writeNext(): Promise<void> {
    return this.writeCurrent();
  }

  promoteNext(): Promise<void> {
    return this.writeCurrent();
  }

  discardNext(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * The writable store plus read-only sources behind it. Reads prefer the writable store (a credential the agent wrote,
 * for example after a rotation, is newer than the one an orchestrator mounted), then each source in order. All writes
 * go to the writable store. Without a writable store the agent can run but not rotate by itself.
 */
export class LayeredCredentialStore implements CredentialStore {
  constructor(
    private readonly primary: CredentialStore | null,
    private readonly sources: readonly CredentialStore[],
  ) {}

  get kind(): string {
    return [this.primary, ...this.sources]
      .filter((store): store is CredentialStore => store !== null)
      .map((store) => store.kind)
      .join('+');
  }

  get writable(): boolean {
    return this.primary?.writable === true;
  }

  async readCurrent(): Promise<StoredCredential | null> {
    if (this.primary !== null) {
      const own = await this.primary.readCurrent();
      if (own !== null) return own;
    }
    for (const source of this.sources) {
      const found = await source.readCurrent();
      if (found !== null) return found;
    }
    return null;
  }

  readNext(): Promise<StoredCredential | null> {
    return this.primary === null
      ? Promise.resolve(null)
      : this.primary.readNext();
  }

  private requirePrimary(): CredentialStore {
    if (this.primary === null) {
      throw new CredentialStoreError(
        'read_only',
        'There is no writable credential directory configured',
      );
    }
    return this.primary;
  }

  // `async`: the failure of a missing writable store is a rejected promise, like every other store failure.
  async writeCurrent(credential: StoredCredential): Promise<void> {
    await this.requirePrimary().writeCurrent(credential);
  }

  async writeNext(credential: StoredCredential): Promise<void> {
    await this.requirePrimary().writeNext(credential);
  }

  async promoteNext(): Promise<void> {
    await this.requirePrimary().promoteNext();
  }

  discardNext(): Promise<void> {
    return this.primary === null
      ? Promise.resolve()
      : this.primary.discardNext();
  }
}
