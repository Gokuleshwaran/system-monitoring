// The time windows of the history page (E8-12, CLAUDE.md section 9). They match the API's preset ranges; a test checks
// that the API accepts every one. The range lives in the URL (`?range=6h`), so a link or reload shows the same view.
export const HISTORY_RANGES = ['15m', '1h', '6h', '24h', '7d', '30d'] as const;
export type HistoryRange = (typeof HISTORY_RANGES)[number];
export const DEFAULT_HISTORY_RANGE: HistoryRange = '1h';

export const RANGE_LABEL: Readonly<Record<HistoryRange, string>> = {
  '15m': 'last 15 minutes',
  '1h': 'last hour',
  '6h': 'last 6 hours',
  '24h': 'last 24 hours',
  '7d': 'last 7 days',
  '30d': 'last 30 days',
};

/** An unknown or missing value falls back to the default instead of failing. */
export function parseRange(value: string | null | undefined): HistoryRange {
  return (
    HISTORY_RANGES.find((range) => range === value) ?? DEFAULT_HISTORY_RANGE
  );
}
