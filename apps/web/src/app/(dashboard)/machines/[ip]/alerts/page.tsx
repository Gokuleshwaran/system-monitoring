import { Suspense } from 'react';
import { MachineAlerts } from '../../../../../components/alerts/alerts-pages';

// Alerts of the selected machine (E8-14).
export default function MachineAlertsPage() {
  return (
    <Suspense fallback={<p role="status">Loading…</p>}>
      <MachineAlerts />
    </Suspense>
  );
}
