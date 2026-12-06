import { Suspense } from 'react';
import { MachineRecommendations } from '../../../../../components/recommendations/recommendations-pages';

// Recommendations for the selected machine (E8-15).
export default function MachineRecommendationsPage() {
  return (
    <Suspense fallback={<p role="status">Loading…</p>}>
      <MachineRecommendations />
    </Suspense>
  );
}
