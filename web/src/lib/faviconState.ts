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

// Highlight the active pair. Waiting takes precedence over a running agent.
export function faviconSvg(state: FaviconState): string {
  if (state === "running") return badgeSvg([orbit[0].color, "#2474ef", "#2474ef"]);
  if (state === "waiting") return badgeSvg(["#df2050", "#df2050", "#ffcb32"]);
  return badgeSvg();
}

export function faviconDataUri(state: FaviconState): string {
  return `data:image/svg+xml,${encodeURIComponent(faviconSvg(state))}`;
}
