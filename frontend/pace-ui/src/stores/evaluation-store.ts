import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

const STALE_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes

interface EvaluationState {
  activeEvaluationId: string | null;
  isEvaluating: boolean;
  startedAt: number | null;
  setActiveEvaluation: (id: string) => void;
  clearActiveEvaluation: () => void;
}

export const useEvaluationStore = create<EvaluationState>()(
  persist(
    (set) => ({
      activeEvaluationId: null,
      isEvaluating: false,
      startedAt: null,

      setActiveEvaluation: (id) =>
        set({ activeEvaluationId: id, isEvaluating: true, startedAt: Date.now() }),

      clearActiveEvaluation: () =>
        set({ activeEvaluationId: null, isEvaluating: false, startedAt: null }),
    }),
    {
      name: 'pace-evaluation',
      storage: createJSONStorage(() => sessionStorage),
      onRehydrateStorage: () => (state) => {
        if (!state?.startedAt || !state.activeEvaluationId) return;
        if (Date.now() - state.startedAt > STALE_THRESHOLD_MS) {
          state.clearActiveEvaluation();
        }
      },
    },
  ),
);
