import { Suspense } from 'react';
import { AllRecommendations } from '../../../components/recommendations/recommendations-pages';

// Recommendations of every machine (E8-15). `useSearchParams` needs a Suspense boundary.
export default function RecommendationsPage() {
  return (
    <Suspense fallback={<p role="status">Loading…</p>}>
      <AllRecommendations />
    </Suspense>
  );
}
