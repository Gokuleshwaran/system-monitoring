import { Suspense } from 'react';
import { MachineHistory } from '../../../../../components/machine-history/machine-history';

// Historical charts of the selected machine (E8-12). `useSearchParams` needs a Suspense boundary.
export default function HistoryPage() {
  return (
    <Suspense fallback={<p role="status">Loading…</p>}>
      <MachineHistory />
    </Suspense>
  );
}
