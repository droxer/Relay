import { create } from "zustand";

type SupersededQuestionState = {
  /** Session IDs whose last submitted Answer hit `409 question_superseded`. */
  bySession: Record<string, true>;
  mark: (sessionId: string) => void;
  clear: (sessionId: string) => void;
};

/**
 * Tracks a `question_superseded` rejection across `AwaitingInputPrompt`
 * remounts (since the refreshed wait carries a new `questionId` key or
 * disappears entirely when answered elsewhere).
 */
export const useSupersededQuestionStore = create<SupersededQuestionState>((set) => ({
  bySession: {},
  mark: (sessionId) => set((state) => (
    state.bySession[sessionId] ? state : { bySession: { ...state.bySession, [sessionId]: true } }
  )),
  clear: (sessionId) => set((state) => {
    if (!state.bySession[sessionId]) return state;
    const next = { ...state.bySession };
    delete next[sessionId];
    return { bySession: next };
  }),
}));
