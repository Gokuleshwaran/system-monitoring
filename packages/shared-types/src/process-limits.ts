// Limits of the process payloads (story E3-7, docs/api/contracts.md sections 2.9 and 4). Browser-safe constants.

/** Top-process snapshots in one request. */
export const MAX_TOP_SNAPSHOTS = 100;

/** Hard cap of one ranked list; the machine's configured top_n (5 to 50, default 20) is the effective limit. */
export const MAX_TOP_LIST_ENTRIES = 50;
export const DEFAULT_TOP_N = 20;

/** Processes in one full inventory. */
export const MAX_INVENTORY_PROCESSES = 5000;

/** Body limit of the inventory endpoint (2 MiB): 5000 processes with long names can exceed 1 MiB. */
export const MAX_INVENTORY_BODY_BYTES = 2 * 1024 * 1024;

export const MAX_PROCESS_NAME_LENGTH = 255;
