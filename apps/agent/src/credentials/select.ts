// Chooses the credential store of this host (E6-8). Nothing here guesses a weaker place: Linux and Docker use a file
// the service user owns (0600 in a 0700 directory) plus, when present, a systemd credential or a Docker secret that
// is only read; Windows uses DPAPI in a restricted directory. On any other platform there is no store, and the agent
// refuses to run. The paths come from the agent's own environment variables and are never placed in a command.
import { windowsCredentialDirectory } from '../collectors/commands.js';
import { FileCredentialStore } from './file-store.js';
import {
  createIcaclsRestrict,
  createPowerShellDpapi,
} from './powershell-dpapi.js';
import {
  LayeredCredentialStore,
  ReadOnlyFileSource,
} from './readonly-store.js';
import { CredentialStoreError } from './types.js';
import type { CredentialStore } from './types.js';
import { DpapiCredentialStore } from './windows-store.js';

export const DEFAULT_LINUX_CREDENTIAL_DIRECTORY =
  '/var/lib/smd-agent/credentials';
/** The file name an operator gives `LoadCredential=` in the systemd unit. */
export const SYSTEMD_CREDENTIAL_NAME = 'smd-agent-credential';
export const DEFAULT_DOCKER_SECRET_FILE = '/run/secrets/smd_agent_credential';

export interface StoreEnvironment {
  /** Where the agent keeps the file it writes (Linux and Docker). */
  readonly AGENT_CREDENTIAL_DIR?: string | undefined;
  /** A mounted, read-only credential file (a Docker secret). */
  readonly AGENT_CREDENTIAL_FILE?: string | undefined;
  /** Set by systemd for a unit with `LoadCredential=`. */
  readonly CREDENTIALS_DIRECTORY?: string | undefined;
}

export function createCredentialStore(
  platform: NodeJS.Platform,
  env: StoreEnvironment,
): CredentialStore {
  if (platform === 'win32') {
    return new DpapiCredentialStore({
      directory: windowsCredentialDirectory(),
      dpapi: createPowerShellDpapi(),
      restrictDirectory: createIcaclsRestrict(),
    });
  }
  if (platform === 'linux') {
    const sources: CredentialStore[] = [];
    if (
      env.CREDENTIALS_DIRECTORY !== undefined &&
      env.CREDENTIALS_DIRECTORY !== ''
    ) {
      sources.push(
        new ReadOnlyFileSource(
          'systemd',
          `${env.CREDENTIALS_DIRECTORY.replace(/\/+$/, '')}/${SYSTEMD_CREDENTIAL_NAME}`,
        ),
      );
    }
    sources.push(
      new ReadOnlyFileSource(
        'docker-secret',
        env.AGENT_CREDENTIAL_FILE ?? DEFAULT_DOCKER_SECRET_FILE,
      ),
    );
    return new LayeredCredentialStore(
      new FileCredentialStore({
        directory:
          env.AGENT_CREDENTIAL_DIR ?? DEFAULT_LINUX_CREDENTIAL_DIRECTORY,
      }),
      sources,
    );
  }
  throw new CredentialStoreError(
    'unavailable',
    `No credential store is available on ${platform}`,
  );
}
