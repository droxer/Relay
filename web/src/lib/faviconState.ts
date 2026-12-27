import { badgeSvg, orbit } from "./orbit.ts";
import { groupThreads } from "./threadGroups.ts";
import type { ThreadItem } from "./threads.js";
import type { ThreadWaitSource } from "./awaitingInput.ts";

export type FaviconState = "idle" | "running" | "waiting";

export function faviconState(items: readonly ThreadItem[], tasks: ThreadWaitSource = []): FaviconState {
  const groups = groupThreads(items, tasks);
  if (groups.needsYou.length > 0) return "waiting";
  return groups.running.length > 0 ? "running" : "idle";
}

// Highlight the active pair using the light palette's mark tokens
// (--live-mark / --err-mark / --warn-mark). Waiting takes precedence over a
// running agent.
export function faviconSvg(state: FaviconState): string {
  if (state === "running") return badgeSvg([orbit[0].color, "#2563eb", "#2563eb"]);
  if (state === "waiting") return badgeSvg(["#d12340", "#d12340", "#d97706"]);
  return badgeSvg();
}

export function faviconDataUri(state: FaviconState): string {
  return `data:image/svg+xml,${encodeURIComponent(faviconSvg(state))}`;
}
