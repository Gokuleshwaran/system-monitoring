// Test data uses only the reserved documentation ranges of RFC 5737, which are never routed on a real network:
// 192.0.2.0/24, 198.51.100.0/24 and 203.0.113.0/24 (E11-2, CLAUDE.md section 8). That gives 762 addresses.

export const DOCUMENTATION_BLOCKS = [
  '192.0.2',
  '198.51.100',
  '203.0.113',
] as const;

/** Hosts .1 to .254 of each block. */
export const MAX_SYNTHETIC_IPS = DOCUMENTATION_BLOCKS.length * 254;

/** The synthetic address of a machine index (0-based). */
export function syntheticIp(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= MAX_SYNTHETIC_IPS) {
    throw new RangeError(
      `index must be an integer from 0 to ${MAX_SYNTHETIC_IPS - 1}`,
    );
  }
  const block = DOCUMENTATION_BLOCKS[Math.floor(index / 254)] as string;
  return `${block}.${(index % 254) + 1}`;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** True for an address inside one of the documentation ranges. */
export function isDocumentationIp(text: string): boolean {
  const match = IPV4.exec(text);
  if (match === null) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return false;
  const prefix = `${octets[0]}.${octets[1]}.${octets[2]}`;
  return (DOCUMENTATION_BLOCKS as readonly string[]).includes(prefix);
}

/** Documentation CIDR for an enrollment token that covers the synthetic machines. */
export const SYNTHETIC_CIDRS = [
  '192.0.2.0/24',
  '198.51.100.0/24',
  '203.0.113.0/24',
] as const;
