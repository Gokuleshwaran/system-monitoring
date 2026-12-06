import { Suspense } from 'react';
import { MachineProcesses } from '../../../../../components/machine-processes/machine-processes';

// The process explorer of the selected machine (E8-13). `useSearchParams` needs a Suspense boundary.
export default function ProcessesPage() {
  return (
    <Suspense fallback={<p role="status">Loading…</p>}>
      <MachineProcesses />
    </Suspense>
  );
}
