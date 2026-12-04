// Test helper: a self-signed X.509 certificate and key generated at test time with `node:crypto` only (an ECDSA
// P-256 key, a hand-built DER structure). No private key is ever committed, and no OpenSSL or dependency is
// needed. The certificate is its own trust anchor, so a test passes it as the client's `ca` and as the server's
// `cert`. Never used outside tests.
import { generateKeyPairSync, sign } from 'node:crypto';

type Bytes = Buffer;

function length(size: number): Bytes {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...content: Bytes[]): Bytes {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const sequence = (...items: Bytes[]): Bytes => tlv(0x30, ...items);
const set = (...items: Bytes[]): Bytes => tlv(0x31, ...items);
const octets = (content: Bytes): Bytes => tlv(0x04, content);
const bool = (value: boolean): Bytes =>
  tlv(0x01, Buffer.from([value ? 0xff : 0x00]));

function integer(value: number): Bytes {
  const bytes: number[] = [];
  for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  if (bytes.length === 0) bytes.push(0);
  if ((bytes[0] as number) & 0x80) bytes.unshift(0);
  return tlv(0x02, Buffer.from(bytes));
}

function oid(dotted: string): Bytes {
  const parts = dotted.split('.').map((part) => Number.parseInt(part, 10));
  const bytes: number[] = [(parts[0] as number) * 40 + (parts[1] as number)];
  for (const part of parts.slice(2)) {
    const chunk: number[] = [part & 0x7f];
    for (let rest = part >> 7; rest > 0; rest >>= 7) {
      chunk.unshift((rest & 0x7f) | 0x80);
    }
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function utcTime(date: Date): Bytes {
  const two = (value: number): string => String(value).padStart(2, '0');
  const text = `${two(date.getUTCFullYear() % 100)}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(text, 'ascii'));
}

function name(commonName: string): Bytes {
  return sequence(
    set(sequence(oid('2.5.4.3'), tlv(0x0c, Buffer.from(commonName, 'utf8')))),
  );
}

export interface SelfSignedOptions {
  readonly commonName?: string;
  /** DNS names for the subject alternative name. */
  readonly dnsNames?: readonly string[];
  /** IPv4 addresses for the subject alternative name, as octets (no address parsing in the agent). */
  readonly ipAddresses?: ReadonlyArray<
    readonly [number, number, number, number]
  >;
  /** Days from now; negative makes an already expired certificate. */
  readonly validDays?: number;
}

export interface SelfSignedCertificate {
  readonly certPem: string;
  readonly keyPem: string;
}

export function createSelfSignedCertificate(
  options: SelfSignedOptions = {},
): SelfSignedCertificate {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const commonName = options.commonName ?? 'smd-test';
  const names: Bytes[] = [
    ...(options.dnsNames ?? ['localhost']).map((dns) =>
      tlv(0x82, Buffer.from(dns, 'ascii')),
    ),
    ...(options.ipAddresses ?? [[127, 0, 0, 1]]).map((octets) =>
      tlv(0x87, Buffer.from(octets)),
    ),
  ];
  const days = options.validDays ?? 30;
  const now = Date.now();
  const notBefore = new Date(now - 24 * 3600 * 1000);
  const notAfter = new Date(now + days * 24 * 3600 * 1000);
  const algorithm = sequence(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const extensions = tlv(
    0xa3,
    sequence(
      sequence(
        oid('2.5.29.19'),
        bool(true),
        octets(sequence(bool(true))), // basicConstraints: CA
      ),
      sequence(oid('2.5.29.17'), octets(sequence(...names))), // subjectAltName
    ),
  );
  const tbs = sequence(
    tlv(0xa0, integer(2)), // version 3
    integer(Math.floor(Math.random() * 2 ** 31) + 1),
    algorithm,
    name(commonName),
    sequence(utcTime(notBefore), utcTime(notAfter)),
    name(commonName),
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  );
  const signature = sign('sha256', tbs, privateKey);
  const certificate = sequence(
    tbs,
    algorithm,
    tlv(0x03, Buffer.concat([Buffer.from([0]), signature])),
  );
  const pem = (label: string, der: Bytes): string =>
    `-----BEGIN ${label}-----\n${(der.toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n-----END ${label}-----\n`;
  return {
    certPem: pem('CERTIFICATE', certificate),
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}
