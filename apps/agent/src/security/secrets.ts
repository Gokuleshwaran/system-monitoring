// What counts as a credential or token, shared by the config loader (which refuses such fields in the file) and
// the logger (which redacts them). One definition, so the two cannot drift apart (CLAUDE.md section 8).

/** Field names that hold a credential, token or secret. */
export const CREDENTIAL_KEY =
  /token|credential|secret|passw(or)?d|api[_-]?key|authorization|bearer|private[_-]?key/i;

/** Whole values that look like a credential whatever field they are in. */
export const CREDENTIAL_VALUE = [
  /^bearer\s+\S+/i,
  /^eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*$/, // a JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/** Credential-shaped fragments inside free text (log messages, error messages). Each is replaced in place. */
export const CREDENTIAL_TEXT: readonly RegExp[] = [
  /\bBearer\s+[\w.~+/=-]+/gi,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  // The name may have a prefix (access_token, client_secret, x-api-key): everything word-like before the keyword.
  /\b([\w-]*(?:authorization|token|secret|passw(?:or)?d|api[_-]?key|credential))(\s*[=:]\s*)[^\s,;&"']+/gi,
];

export const REDACTED = '[redacted]';
