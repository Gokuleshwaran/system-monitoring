// Value types that collectors return and the sample assembler reads, besides the raw metric types in
// `normalize/raw.ts`. None of them can carry a command line, environment, user name or file path.

/** Host details for enrollment and the heartbeat `system` object (display only, never a machine key). */
export interface HostMetadata {
  readonly hostname?: string;
  readonly os_version?: string;
  readonly arch?: string;
  readonly cpu_model?: string;
  readonly cpu_logical_cores?: number;
  readonly ram_total_bytes?: number;
  /** Absent means unknown. */
  readonly is_vm?: boolean;
}

/** Reads one text source (a `/proc` file, a fixture in tests). Rejects with a Node errno error. */
export type ReadText = (path: string) => Promise<string>;
