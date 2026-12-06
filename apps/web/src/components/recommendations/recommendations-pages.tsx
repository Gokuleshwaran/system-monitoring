'use client';

// The two recommendation pages (E8-15): all machines (D10) and one machine (D11). The state is in the URL; the first
// page refreshes every 15 s (recommendations change slowly) and a later page does not (its cursor is tied to the list).
import {
  machineRecommendationsContract,
  recommendationsContract,
} from '@smd/api-contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../lib/api';
import { useSelectedMachine } from '../machine-scope/machine-scope';
import {
  parseState,
  RecommendationsPanel,
  resolvedQuery,
} from './recommendations-panel';
import type { RecommendationState } from './recommendations-panel';

const PAGE_SIZE = 25;
const POLL_MS = 15_000;

function useListState() {
  const router = useRouter();
  const pathname = usePathname();
  const state = parseState(useSearchParams().get('state'));
  const [cursors, setCursors] = useState<readonly string[]>([]);
  useEffect(() => setCursors([]), [state]);
  const choose = (next: RecommendationState) =>
    router.replace(
      next === 'current' ? pathname : `${pathname}?state=${next}`,
      { scroll: false },
    );
  return {
    state,
    choose,
    cursors,
    cursor: cursors[cursors.length - 1],
    setCursors,
  };
}

export function AllRecommendations() {
  const { state, choose, cursors, cursor, setCursors } = useListState();
  const query = useMemo(
    () => ({ resolved: resolvedQuery(state), limit: PAGE_SIZE, cursor }),
    [state, cursor],
  );
  const result = useApi(
    recommendationsContract,
    { query },
    { pollMs: cursors.length === 0 ? POLL_MS : 0 },
  );
  return (
    <RecommendationsPanel
      title="Recommendations"
      state={state}
      onState={choose}
      showMachine
      result={result}
      page={cursors.length + 1}
      onPrevious={
        cursors.length === 0 ? null : () => setCursors((c) => c.slice(0, -1))
      }
      onNext={
        result.data?.next_cursor
          ? () => setCursors((c) => [...c, result.data?.next_cursor ?? ''])
          : null
      }
    />
  );
}

export function MachineRecommendations() {
  const { ip } = useSelectedMachine();
  const { state, choose, cursors, cursor, setCursors } = useListState();
  const query = useMemo(
    () => ({ resolved: resolvedQuery(state), limit: PAGE_SIZE, cursor }),
    [state, cursor],
  );
  const result = useApi(
    machineRecommendationsContract,
    { params: { ip }, query },
    { pollMs: cursors.length === 0 ? POLL_MS : 0 },
  );
  return (
    <RecommendationsPanel
      title={`Recommendations for ${ip}`}
      state={state}
      onState={choose}
      showMachine={false}
      result={result}
      page={cursors.length + 1}
      onPrevious={
        cursors.length === 0 ? null : () => setCursors((c) => c.slice(0, -1))
      }
      onNext={
        result.data?.next_cursor
          ? () => setCursors((c) => [...c, result.data?.next_cursor ?? ''])
          : null
      }
    />
  );
}
