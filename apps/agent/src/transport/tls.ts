// TLS trust for the agent (E5-4, decision P): the operating system's certificate store plus an optional extra
// CA file (added, never replacing), TLS 1.2 or newer, hostname and certificate validation always on. There is
// no option to skip verification, and the agent refuses to start when the environment tries to switch it off.
import { readFileSync, statSync } from 'node:fs';
import tls from 'node:tls';

const MAX_CA_FILE_BYTES = 1024 * 1024;
const PEM_CERTIFICATE =
  /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

export class UnsafeTlsEnvironmentError extends Error {
  constructor() {
    super(
      'NODE_TLS_REJECT_UNAUTHORIZED=0 disables certificate validation and is not allowed. Unset it.',
    );
    this.name = 'UnsafeTlsEnvironmentError';
  }
}

export class InvalidCaFileError extends Error {
  constructor(reason: string) {
    super(`The extra CA file is not usable: ${reason}.`);
    this.name = 'InvalidCaFileError';
  }
}

/** Throws when the environment asks Node to skip certificate validation. */
export function assertSafeTlsEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  if (env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0') {
    throw new UnsafeTlsEnvironmentError();
  }
}

/** Reads the certificates of a PEM file. Throws without echoing the file content. */
export function readCaFile(path: string): string[] {
  let text: string;
  try {
    if (statSync(path).size > MAX_CA_FILE_BYTES) {
      throw new InvalidCaFileError('it is larger than 1 MiB');
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof InvalidCaFileError) throw error;
    throw new InvalidCaFileError('it cannot be read');
  }
  const certificates = text.match(PEM_CERTIFICATE) ?? [];
  if (certificates.length === 0) {
    throw new InvalidCaFileError('it contains no PEM certificate');
  }
  return certificates;
}

export interface TrustSources {
  /** Defaults to Node's reading of the operating system store. */
  readonly systemCertificates?: () => string[];
  /** Defaults to Node's bundled Mozilla roots, used only when the system store is empty. */
  readonly bundledCertificates?: () => string[];
}

export interface TrustedCertificates {
  readonly certificates: readonly string[];
  readonly source: 'system' | 'bundled';
  readonly extra: number;
}

/**
 * The trust anchors: the system store (or, when it is empty as in a minimal container, Node's bundled roots)
 * plus the certificates of the optional extra CA file.
 */
export function loadTrustedCertificates(
  options: { readonly caFile?: string | undefined } & TrustSources = {},
): TrustedCertificates {
  const system = (
    options.systemCertificates ?? (() => tls.getCACertificates('system'))
  )();
  const base =
    system.length > 0
      ? system
      : (
          options.bundledCertificates ??
          (() => tls.getCACertificates('bundled'))
        )();
  const extra =
    options.caFile === undefined || options.caFile === ''
      ? []
      : readCaFile(options.caFile);
  return {
    certificates: [...base, ...extra],
    source: system.length > 0 ? 'system' : 'bundled',
    extra: extra.length,
  };
}
