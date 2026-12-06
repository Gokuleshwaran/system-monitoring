'use client';

// The two alert pages (E8-14): all machines (D7, `/alerts`) and one machine (D8, `/machines/[ip]/alerts`). The filters
// are in the URL; the first page is refreshed every 5 s and a later page is not (its cursor is tied to the list).
import { alertsContract, machineAlertsContract } from '@smd/api-contracts';
import { parseMachineIp } from '@smd/validation';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { LATEST_POLL_MS, useApi } from '../../lib/api';
import { useSelectedMachine } from '../machine-scope/machine-scope';
import { AlertsPanel } from './alerts-panel';
import type { AlertFilters } from './alerts-panel';

const PAGE_SIZE = 25;
const DEFAULT_STATUS = 'active';

function useFilters() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const filters: AlertFilters = {
    status: params.get('status') ?? DEFAULT_STATUS,
    severity: params.get('severity') ?? '',
    rule: params.get('rule') ?? '',
    machine: params.get('machine') ?? '',
  };
  const setFilters = (patch: Partial<AlertFilters>) => {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(patch)) {
      if (
        value === undefined ||
        value === '' ||
        (key === 'status' && value === DEFAULT_STATUS)
      ) {
        next.delete(key);
      } else next.set(key, value);
    }
    const text = next.toString();
    router.replace(text ? `${pathname}?${text}` : pathname, { scroll: false });
  };
  return { filters, setFilters };
}

function filterQuery(filters: AlertFilters) {
  return {
    status: filters.status || undefined,
    severity: filters.severity || undefined,
    rule_key: filters.rule.trim() || undefined,
  };
}

function usePaging(resetKey: string) {
  const [cursors, setCursors] = useState<readonly string[]>([]);
  useEffect(() => setCursors([]), [resetKey]);
  return { cursors, cursor: cursors[cursors.length - 1], setCursors };
}

export function AllAlerts() {
  const { filters, setFilters } = useFilters();
  const { cursors, cursor, setCursors } = usePaging(JSON.stringify(filters));
  // A machine filter that is not a valid IPv4 address is not sent; the box stays as typed.
  const machine = parseMachineIp(filters.machine.trim());
  const query = useMemo(
    () => ({
      ...filterQuery(filters),
      machine_ip: machine.ok ? machine.ip : undefined,
      limit: PAGE_SIZE,
      cursor,
    }),
    [filters, machine.ok, machine.ok ? machine.ip : null, cursor],
  );
  const result = useApi(
    alertsContract,
    { query },
    { pollMs: cursors.length === 0 ? LATEST_POLL_MS : 0 },
  );
  return (
    <AlertsPanel
      title="Alerts"
      filters={filters}
      onFilter={setFilters}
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

export function MachineAlerts() {
  const { ip } = useSelectedMachine();
  const { filters, setFilters } = useFilters();
  const { cursors, cursor, setCursors } = usePaging(JSON.stringify(filters));
  const query = useMemo(
    () => ({ ...filterQuery(filters), limit: PAGE_SIZE, cursor }),
    [filters, cursor],
  );
  const result = useApi(
    machineAlertsContract,
    { params: { ip }, query },
    { pollMs: cursors.length === 0 ? LATEST_POLL_MS : 0 },
  );
  return (
    <AlertsPanel
      title={`Alerts of ${ip}`}
      filters={filters}
      onFilter={setFilters}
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
