// The transport of the agent (E5-4): HTTPS client, TLS trust, response classification and the credential
// interface. Collector code must never import this module.
export {
  MAX_RESPONSE_BYTES,
  TransportClient,
  interpretResponse,
} from './client.js';
export type {
  AnonymousPoster,
  PostOptions,
  Poster,
  TransportClientOptions,
} from './client.js';
export { classifyFailure, parseProblem } from './classify.js';
export type {
  PauseReason,
  ResponseParts,
  RetryReason,
  TransportOutcome,
} from './classify.js';
export { SecretString, staticCredentials } from './credentials.js';
export type { AgentCredentials, CredentialProvider } from './credentials.js';
export { InvalidServerUrlError, parseServerUrl } from './server-url.js';
export {
  InvalidCaFileError,
  UnsafeTlsEnvironmentError,
  assertSafeTlsEnvironment,
  loadTrustedCertificates,
  readCaFile,
} from './tls.js';
export type { TrustSources, TrustedCertificates } from './tls.js';
