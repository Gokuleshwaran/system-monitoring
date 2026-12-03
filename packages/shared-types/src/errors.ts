// Error codes. The IP validation reasons are defined here (story E3-3); the full catalog with statuses and
// retry flags is added next to them by E3-4 (docs/api/contracts.md section 2.5).

/** Why an IP address is not a usable machine IP (docs/api/contracts.md section 2.2). */
export const IP_ERROR_CODES = [
  'ip_malformed',
  'ip_ambiguous_spelling',
  'ip_range_not_allowed',
  'ip_loopback',
  'ip_link_local',
  'ip_unspecified',
  'ip_multicast',
  'ip_reserved',
  'ip_ipv6_not_supported',
] as const;
export type IpErrorCode = (typeof IP_ERROR_CODES)[number];
