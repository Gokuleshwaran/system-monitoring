// The agent needs Node.js 22.15 or newer (decision P): `node:sqlite` without a flag (22.13) and the system
// certificate store through `tls.getCACertificates('system')` (22.15).
export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 15;
export const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}`;

export class UnsupportedNodeVersionError extends Error {
  constructor(version: string) {
    super(
      `Node.js ${version} is not supported: the agent needs Node.js ${MIN_NODE_VERSION} or newer.`,
    );
    this.name = 'UnsupportedNodeVersionError';
  }
}

/** Throws when the running Node.js is older than the supported version (E4-2 AC5, raised in E5-2). */
export function assertNodeVersion(
  version: string = process.versions.node,
): void {
  const [majorText, minorText] = version.split('.');
  const major = Number.parseInt(majorText ?? '', 10);
  const minor = Number.parseInt(minorText ?? '', 10);
  if (
    !Number.isInteger(major) ||
    !Number.isInteger(minor) ||
    major < MIN_NODE_MAJOR ||
    (major === MIN_NODE_MAJOR && minor < MIN_NODE_MINOR)
  ) {
    throw new UnsupportedNodeVersionError(version);
  }
}
