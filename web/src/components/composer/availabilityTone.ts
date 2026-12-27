import type { StateTone } from "../StateMark";

/**
 * Availability → pip tone, shared by every agent picker in the composer (the
 * target picker and the handoff panel), so the two cannot drift into different
 * hues for the same word.
 *
 * Aligns with statusTone/agentAvailabilityTone: ready = good, busy = live,
 * pending = warn, offline/inactive = neutral (absence is not failure).
 */
const PIP_TONE: Record<string, StateTone> = {
  ready: "good",
  busy: "live",
  pending: "warn",
  offline: "neutral",
  inactive: "neutral",
};

export const availabilityPipTone = (availability: string): StateTone =>
  PIP_TONE[availability] ?? "neutral";
