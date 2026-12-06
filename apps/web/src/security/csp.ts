// The Content-Security-Policy of the dashboard (E10-8, decision W). Built per request in `src/proxy.ts` with a fresh
// nonce. Pure functions, so every rule has a test. The browser may talk to this site, the API and (for sign-in)
// the Supabase project, and to nothing else. It starts in report-only mode for one release (`CSP_MODE`); set
// `CSP_MODE=enforce` to enforce.

export type CspMode = 'report-only' | 'enforce';

/** `CSP_MODE`: anything but the exact word `enforce` is report-only, so a typo never blocks the site. */
export function parseCspMode(value: string | undefined): CspMode {
  return value === 'enforce' ? 'enforce' : 'report-only';
}

export function cspHeaderName(mode: CspMode): string {
  return mode === 'enforce'
    ? 'Content-Security-Policy'
    : 'Content-Security-Policy-Report-Only';
}

/** The origin (`https://host:port`) of a URL, or undefined when it is not a valid http(s) URL. */
export function originOf(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}

/** A fresh, unpredictable nonce for one response. */
export function newNonce(): string {
  return btoa(crypto.randomUUID());
}

export interface CspInput {
  readonly nonce: string;
  /** Public API URL the browser calls (any URL; only its origin is used). */
  readonly apiUrl?: string | undefined;
  /** Supabase project URL the browser signs in at. */
  readonly supabaseUrl?: string | undefined;
  readonly development?: boolean;
}

export function buildCsp(input: CspInput): string {
  const development = input.development === true;
  const connect = [
    "'self'",
    originOf(input.apiUrl),
    originOf(input.supabaseUrl),
  ].filter((value): value is string => value !== undefined);
  const directives = [
    "default-src 'self'",
    // `strict-dynamic` lets the scripts the framework loads (which carry the nonce) load their chunks.
    `script-src 'self' 'nonce-${input.nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' 'nonce-${input.nonce}'`,
    // React `style` attributes are not covered by a nonce; attributes only, never style elements.
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src ${[...new Set(connect)].join(' ')}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
  if (!development) directives.push('upgrade-insecure-requests');
  return directives.join('; ');
}
