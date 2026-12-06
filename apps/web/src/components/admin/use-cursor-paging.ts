'use client';

// Cursor paging for the admin lists (E8-17): the cursors that led to the current page, reset when the filters change.
import { useEffect, useState } from 'react';

export function useCursorPaging(resetKey: string) {
  const [cursors, setCursors] = useState<readonly string[]>([]);
  useEffect(() => setCursors([]), [resetKey]);
  return {
    cursor: cursors[cursors.length - 1],
    page: cursors.length + 1,
    onPrevious:
      cursors.length === 0 ? null : () => setCursors((c) => c.slice(0, -1)),
    next: (cursor: string | null | undefined) =>
      cursor ? () => setCursors((c) => [...c, cursor]) : null,
  };
}
