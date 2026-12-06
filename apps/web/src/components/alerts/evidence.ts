// How the evidence of an alert or recommendation is shown (E8-14, E8-15). The API sends it as a free key/value record
// of the values that triggered it; the page shows every pair as text, never interprets or hides one, and bounds the
// length of what it prints.
const MAX_VALUE_CHARS = 200;

export function evidenceLabel(key: string): string {
  const text = key.replaceAll('_', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function evidenceValue(value: unknown): string {
  if (value === null || value === undefined) return 'n/a';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return String(value).slice(0, MAX_VALUE_CHARS);
  }
  return JSON.stringify(value).slice(0, MAX_VALUE_CHARS);
}

export function evidenceRows(
  evidence: Readonly<Record<string, unknown>>,
): [string, string][] {
  return Object.entries(evidence).map(([key, value]) => [
    evidenceLabel(key),
    evidenceValue(value),
  ]);
}
