// What counts as a credential or token, shared by the config loader (which refuses such fields in the file) and
// the logger (which redacts them). One definition, so the two cannot drift apart (CLAUDE.md section 8).

/** Field names that hold a credential, token or secret. */
export const CREDENTIAL_KEY =
  /token|credential|secret|passw(or)?d|api[_-]?key|authorization|bearer|private[_-]?key/i;

/** Whole values that look like a credential whatever field they are in. */
export const CREDENTIAL_VALUE = [
  /^bearer\s+\S+/i,
  /^smd[tc]_[A-Za-z0-9_-]{20,}$/, // an enrollment token or an agent credential (E6-1)
  /^eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*$/, // a JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/** Credential-shaped fragments inside free text (log messages, error messages). Each is replaced in place. */
export const CREDENTIAL_TEXT: readonly RegExp[] = [
  /\bBearer\s+[\w.~+/=-]+/gi,
  /\bsmd[tc]_[A-Za-z0-9_-]{20,}/g, // enrollment token or agent credential (E6-1)
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  // The name may have a prefix (access_token, client_secret, x-api-key): everything word-like before the keyword.
  /\b([\w-]*(?:authorization|token|secret|passw(?:or)?d|api[_-]?key|credential))(\s*[=:]\s*)[^\s,;&"']+/gi,
];

export const REDACTED = '[redacted]';

const MAX_STRING_LENGTH = 2000;
const MAX_ARRAY_ITEMS = 100;
const MAX_DEPTH = 6;

/** Replaces credential-shaped fragments in free text and bounds its length. */
export function redactText(text: string): string {
  let result = text;
  for (const pattern of CREDENTIAL_TEXT) {
    result = result.replace(pattern, (...match) => {
      // `key=value` forms keep the key and the separator, everything else is replaced whole.
      const key = match[1];
      const separator = match[2];
      return typeof key === 'string' && typeof separator === 'string'
        ? `${key}${separator}${REDACTED}`
        : REDACTED;
    });
  }
  return result.length > MAX_STRING_LENGTH
    ? `${result.slice(0, MAX_STRING_LENGTH)}…`
    : result;
}

/** Returns a copy that is safe to serialise: credentials replaced, errors reduced to name and message. */
export function redactValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return CREDENTIAL_VALUE.some((shape) => shape.test(value))
      ? REDACTED
      : redactText(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return String(typeof value);
  if (value instanceof Error) {
    // Never the stack: it carries file paths of the host.
    return { name: value.name, message: redactText(value.message) };
  }
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[truncated]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => redactValue(item, depth + 1, seen));
  }
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    result[key] = CREDENTIAL_KEY.test(key)
      ? REDACTED
      : redactValue(child, depth + 1, seen);
  }
  return result;
}
