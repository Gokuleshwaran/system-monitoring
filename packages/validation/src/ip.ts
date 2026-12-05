// The one place that parses, validates, canonicalises and path-encodes IP addresses (story E3-3).
// Browser-safe: no Node.js modules. The agent, the API and the web app all use this module; none of them
// may contain IP parsing of its own (checked by ip-usage.test.ts).
import type { IpErrorCode } from '@smd/shared-types';
import { z } from 'zod';

export const IP_ERROR_MESSAGES: Record<IpErrorCode, string> = {
  ip_malformed: 'Not a valid IPv4 address.',
  ip_ambiguous_spelling:
    'Use four decimal octets without leading zeros, for example 192.168.1.10.',
  ip_range_not_allowed: 'A network range or prefix is not a machine address.',
  ip_loopback: 'A loopback address (127.0.0.0/8) cannot be a machine address.',
  ip_link_local:
    'A link-local address (169.254.0.0/16) cannot be a machine address.',
  ip_unspecified:
    'An unspecified address (0.0.0.0/8) cannot be a machine address.',
  ip_multicast:
    'A multicast address (224.0.0.0/4) cannot be a machine address.',
  ip_reserved: 'A reserved address (240.0.0.0/4) cannot be a machine address.',
  ip_ipv6_not_supported: 'IPv6 machine addresses are not supported yet.',
};

export type IpParseResult =
  | { readonly ok: true; readonly ip: string }
  | { readonly ok: false; readonly code: IpErrorCode };

/** Thrown by the path helpers when the input is not a valid address; `code` says why. */
export class IpFormatError extends Error {
  readonly code: IpErrorCode;
  constructor(code: IpErrorCode) {
    super(IP_ERROR_MESSAGES[code]);
    this.name = 'IpFormatError';
    this.code = code;
  }
}

const MAX_IP_TEXT_LENGTH = 45;

type Ipv4Syntax =
  | { readonly octets: readonly [number, number, number, number] }
  | { readonly code: 'ip_malformed' | 'ip_ambiguous_spelling' };

/** Four decimal octets, 0 to 255, no leading zeros. Short forms and bare integers are "ambiguous". */
function parseIpv4Syntax(text: string): Ipv4Syntax {
  const parts = text.split('.');
  if (parts.length === 4 && parts.every((part) => /^[0-9]+$/.test(part))) {
    if (parts.some((part) => part.length > 1 && part.startsWith('0'))) {
      return { code: 'ip_ambiguous_spelling' };
    }
    const numbers = parts.map(Number);
    if (parts.some((part) => part.length > 3) || numbers.some((n) => n > 255)) {
      return { code: 'ip_malformed' };
    }
    return {
      octets: numbers as unknown as readonly [number, number, number, number],
    };
  }
  // 192.168.1 and 2130706433 are valid to some parsers but mean something else to others.
  if (/^[0-9]+(\.[0-9]+){0,2}$/.test(text)) {
    return { code: 'ip_ambiguous_spelling' };
  }
  return { code: 'ip_malformed' };
}

/**
 * Parses IPv6 text (hexadecimal groups with at most one `::`; no zone id, no embedded IPv4) and returns its
 * canonical RFC 5952 form, or `null` when it is not valid IPv6.
 */
function canonicalizeIpv6(text: string): string | null {
  if (!/^[0-9a-fA-F:]+$/.test(text)) return null;
  const compression = text.indexOf('::');
  if (compression !== text.lastIndexOf('::')) return null;

  let groups: string[];
  if (compression >= 0) {
    const left = text.slice(0, compression);
    const right = text.slice(compression + 2);
    const head = left === '' ? [] : left.split(':');
    const tail = right === '' ? [] : right.split(':');
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array<string>(missing).fill('0'), ...tail];
  } else {
    groups = text.split(':');
  }
  if (groups.length !== 8) return null;
  if (!groups.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group))) return null;

  const words = groups.map((group) => parseInt(group, 16));
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8;) {
    if (words[i] !== 0) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < 8 && words[j] === 0) j += 1;
    if (j - i > bestLength) {
      bestStart = i;
      bestLength = j - i;
    }
    i = j;
  }
  const hex = words.map((word) => word.toString(16));
  if (bestLength < 2) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLength).join(':')}`;
}

/**
 * Validates a reported machine IP: a single host IPv4 address in canonical dotted-decimal form.
 * Release 1 accepts nothing else (IPv6 is recognised only to give it its own error code).
 */
export function parseMachineIp(input: unknown): IpParseResult {
  if (
    typeof input !== 'string' ||
    input.length === 0 ||
    input.length > MAX_IP_TEXT_LENGTH
  ) {
    return { ok: false, code: 'ip_malformed' };
  }
  if (input.includes('/')) return { ok: false, code: 'ip_range_not_allowed' };
  if (input.includes(':')) {
    return canonicalizeIpv6(input) === null
      ? { ok: false, code: 'ip_malformed' }
      : { ok: false, code: 'ip_ipv6_not_supported' };
  }

  const syntax = parseIpv4Syntax(input);
  if ('code' in syntax) return { ok: false, code: syntax.code };

  const [first, second] = syntax.octets;
  if (first === 0) return { ok: false, code: 'ip_unspecified' };
  if (first === 127) return { ok: false, code: 'ip_loopback' };
  if (first === 169 && second === 254)
    return { ok: false, code: 'ip_link_local' };
  if (first >= 224 && first <= 239) return { ok: false, code: 'ip_multicast' };
  if (first >= 240) return { ok: false, code: 'ip_reserved' };
  return { ok: true, ip: input };
}

/** Zod schema for a machine IP. Fails with `params.code` set to the specific IP error code. */
export const ipAddressSchema = z
  .string()
  .superRefine((value, ctx) => {
    const result = parseMachineIp(value);
    if (!result.ok) {
      ctx.addIssue({
        code: 'custom',
        message: IP_ERROR_MESSAGES[result.code],
        params: { code: result.code },
      });
    }
  })
  .brand<'IpAddress'>();
export type IpAddress = z.infer<typeof ipAddressSchema>;

/** Canonical text of any syntactically valid IPv4 or IPv6 address (no machine rules), or an error code. */
function canonicalizeAnyIp(text: string): IpParseResult {
  if (text.length === 0 || text.length > MAX_IP_TEXT_LENGTH) {
    return { ok: false, code: 'ip_malformed' };
  }
  if (text.includes(':')) {
    const canonical = canonicalizeIpv6(text);
    return canonical === null
      ? { ok: false, code: 'ip_malformed' }
      : { ok: true, ip: canonical };
  }
  const syntax = parseIpv4Syntax(text);
  return 'code' in syntax
    ? { ok: false, code: syntax.code }
    : { ok: true, ip: text };
}

/**
 * Encodes an IP for use as the `{ip}` path segment. IPv4 is unchanged; IPv6 is first put into its canonical
 * RFC 5952 form and every colon is percent-encoded (`2001:db8::1` becomes `2001%3Adb8%3A%3A1`).
 */
export function encodeIpForPath(ip: string): string {
  const result = canonicalizeAnyIp(ip);
  if (!result.ok) throw new IpFormatError(result.code);
  return encodeURIComponent(result.ip);
}

/** Decodes an `{ip}` path segment back to the canonical address. Throws `IpFormatError` when it is invalid. */
export function decodeIpFromPath(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new IpFormatError('ip_malformed');
  }
  const result = canonicalizeAnyIp(decoded);
  if (!result.ok) throw new IpFormatError(result.code);
  return result.ip;
}

/** The `{ip}` path parameter of machine-scoped routes: decoded, then validated as a machine IP. */
export const ipPathParamSchema = z
  .string()
  .transform((segment, ctx) => {
    try {
      return decodeIpFromPath(segment);
    } catch (error) {
      const code: IpErrorCode =
        error instanceof IpFormatError ? error.code : 'ip_malformed';
      ctx.addIssue({
        code: 'custom',
        message: IP_ERROR_MESSAGES[code],
        params: { code },
      });
      return z.NEVER;
    }
  })
  .pipe(ipAddressSchema);

// ---------------------------------------------------------------------------------------------------------
// Bound networks (E6-1, E6-2): the CIDR an enrollment token and its agent are limited to.
// ---------------------------------------------------------------------------------------------------------

export const BOUND_CIDR_PREFIX = { min: 8, max: 32 } as const;

export type CidrParseResult =
  | {
      readonly ok: true;
      /** Canonical text: network address and prefix, host bits zero (the form PostgreSQL `cidr` stores). */
      readonly cidr: string;
      readonly prefix: number;
    }
  | { readonly ok: false; readonly message: string };

function ipv4ToNumber(text: string): number | null {
  const syntax = parseIpv4Syntax(text);
  if ('code' in syntax) return null;
  const [a, b, c, d] = syntax.octets;
  return ((a * 256 + b) * 256 + c) * 256 + d;
}

function cidrMask(prefix: number): number {
  return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
}

/**
 * Validates the network an enrollment token is bound to: IPv4 only, `a.b.c.d/n` with n from 8 to 32 and no host
 * bits set (10.0.0.5/24 is refused rather than silently widened or narrowed).
 */
export function parseBoundCidr(input: unknown): CidrParseResult {
  if (typeof input !== 'string' || input.length === 0 || input.length > 18) {
    return { ok: false, message: 'Not a valid IPv4 network.' };
  }
  if (input.includes(':')) {
    return { ok: false, message: 'IPv6 networks are not supported yet.' };
  }
  const match = /^([0-9.]+)\/([0-9]{1,2})$/.exec(input);
  if (match === null) {
    return {
      ok: false,
      message: 'Use an IPv4 network such as 192.168.1.0/24.',
    };
  }
  const address = ipv4ToNumber(match[1] ?? '');
  const prefix = Number(match[2]);
  if (
    address === null ||
    ((match[2] ?? '').length > 1 && (match[2] ?? '').startsWith('0'))
  ) {
    return { ok: false, message: 'Not a valid IPv4 network.' };
  }
  if (prefix < BOUND_CIDR_PREFIX.min || prefix > BOUND_CIDR_PREFIX.max) {
    return {
      ok: false,
      message: `The prefix length must be from ${BOUND_CIDR_PREFIX.min} to ${BOUND_CIDR_PREFIX.max}.`,
    };
  }
  if ((address & cidrMask(prefix)) >>> 0 !== address) {
    return {
      ok: false,
      message:
        'The address has bits set outside the prefix; give the network address.',
    };
  }
  return { ok: true, cidr: input, prefix };
}

/** Zod schema for a bound network; the value is the canonical text. */
export const boundCidrSchema = z
  .string()
  .superRefine((value, ctx) => {
    const result = parseBoundCidr(value);
    if (!result.ok) ctx.addIssue({ code: 'custom', message: result.message });
  })
  .brand<'BoundCidr'>();
export type BoundCidr = z.infer<typeof boundCidrSchema>;

/** True when the machine IP lies inside the network. Both must already be valid; anything else is false. */
export function isIpInCidr(ip: string, cidr: string): boolean {
  const network = parseBoundCidr(cidr);
  const address = ipv4ToNumber(ip);
  if (!network.ok || address === null) return false;
  const base = ipv4ToNumber(network.cidr.split('/')[0] ?? '');
  if (base === null) return false;
  return (address & cidrMask(network.prefix)) >>> 0 === base;
}

// ---------------------------------------------------------------------------------------------------------
// Trusted reverse proxies (E6-11): the addresses the API believes when they say a request came in over HTTPS or from
// which client. Written as IPv4 addresses or networks; loopback and private ranges are normal here (a proxy on the
// same host or network), but a very wide network is refused because trusting it lets anyone in it forge the
// forwarded headers.
// ---------------------------------------------------------------------------------------------------------

export const TRUSTED_PROXY_MIN_PREFIX = 16;

export type ProxyParseResult =
  | { readonly ok: true; readonly cidr: string }
  | { readonly ok: false; readonly message: string };

/** `10.0.0.5` or `10.0.0.0/24`; the result always has a prefix (a single address becomes `/32`). */
export function parseTrustedProxy(input: unknown): ProxyParseResult {
  if (typeof input !== 'string' || input.length === 0 || input.length > 18) {
    return { ok: false, message: 'Not a valid IPv4 address or network.' };
  }
  if (input.includes(':')) {
    return { ok: false, message: 'IPv6 proxies are not supported yet.' };
  }
  const [address, prefixText, ...rest] = input.split('/');
  if (rest.length > 0) {
    return { ok: false, message: 'Not a valid IPv4 address or network.' };
  }
  const number = ipv4ToNumber(address ?? '');
  if (number === null) {
    return { ok: false, message: 'Not a valid IPv4 address or network.' };
  }
  const prefix = prefixText === undefined ? 32 : Number(prefixText);
  if (
    prefixText !== undefined &&
    (!/^[0-9]{1,2}$/.test(prefixText) ||
      (prefixText.length > 1 && prefixText.startsWith('0')))
  ) {
    return { ok: false, message: 'Not a valid prefix length.' };
  }
  if (prefix < TRUSTED_PROXY_MIN_PREFIX || prefix > 32) {
    return {
      ok: false,
      message: `Trust at most a /${TRUSTED_PROXY_MIN_PREFIX} network: the prefix must be from ${TRUSTED_PROXY_MIN_PREFIX} to 32.`,
    };
  }
  if ((number & cidrMask(prefix)) >>> 0 !== number) {
    return {
      ok: false,
      message:
        'The address has bits set outside the prefix; give the network address.',
    };
  }
  return { ok: true, cidr: `${address}/${prefix}` };
}
