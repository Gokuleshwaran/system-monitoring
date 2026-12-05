export {
  CredentialHolder,
  newCredentialSecret,
  toAgentCredentials,
} from './holder.js';
export { FileCredentialStore, CURRENT_FILE, NEXT_FILE } from './file-store.js';
export {
  createIcaclsRestrict,
  createPowerShellDpapi,
} from './powershell-dpapi.js';
export {
  LayeredCredentialStore,
  ReadOnlyFileSource,
} from './readonly-store.js';
export {
  DEFAULT_DOCKER_SECRET_FILE,
  DEFAULT_LINUX_CREDENTIAL_DIRECTORY,
  SYSTEMD_CREDENTIAL_NAME,
  createCredentialStore,
} from './select.js';
export type { StoreEnvironment } from './select.js';
export {
  CredentialStoreError,
  isAgentId,
  isCredentialShape,
  parseCredential,
  serializeCredential,
} from './types.js';
export type {
  CredentialStore,
  CredentialStoreErrorCode,
  StoredCredential,
} from './types.js';
export { DpapiCredentialStore } from './windows-store.js';
export type { Dpapi, RestrictDirectory } from './windows-store.js';
