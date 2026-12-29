import { createContext, useContext, useSyncExternalStore } from 'react';
import type { PredictionQueue } from '@/lib/pendingBets';

export const PredictionContext = createContext<PredictionQueue | null>(null);

export function usePredictions() {
  const queue = useContext(PredictionContext);
  if (!queue) throw new Error('Missing prediction provider');
  const state = useSyncExternalStore(queue.subscribe, queue.snapshot);
  return { queue, ...state };
}
