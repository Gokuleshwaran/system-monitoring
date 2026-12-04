// Detects credential-like content in a parsed config file (E4-3, AC4). Only the PATHS of offending fields are
// returned, never their values, so a message built from the result cannot leak a secret. Credentials are
// stored with OS facilities in E6, never in the config file.

const CREDENTIAL_KEY =
  /token|credential|secret|passw(or)?d|api[_-]?key|authorization|bearer|private[_-]?key/i;
const CREDENTIAL_VALUE = [
  /^bearer\s+\S+/i,
  /^eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*$/, // a JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/** Paths (like `queue.api_key` or `servers[0].token`) of fields that look like a credential or token. */
export function findCredentialFields(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) =>
      findCredentialFields(item, `${prefix}[${index}]`),
    );
  }
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([key, child]) => {
      const path = prefix === '' ? key : `${prefix}.${key}`;
      return CREDENTIAL_KEY.test(key)
        ? [path]
        : findCredentialFields(child, path);
    });
  }
  if (
    typeof value === 'string' &&
    CREDENTIAL_VALUE.some((shape) => shape.test(value))
  ) {
    return [prefix === '' ? '$' : prefix];
  }
  return [];
}
