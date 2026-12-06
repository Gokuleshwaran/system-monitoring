import { Suspense } from 'react';
import { AllAlerts } from '../../../components/alerts/alerts-pages';

// Alerts of every machine (E8-14). `useSearchParams` needs a Suspense boundary.
export default function AlertsPage() {
  return (
    <Suspense fallback={<p role="status">Loading…</p>}>
      <AllAlerts />
    </Suspense>
  );
}
