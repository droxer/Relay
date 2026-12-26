import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { faviconState, faviconSvg } from "../src/lib/faviconState.js";
import { orbit } from "../src/lib/orbit.js";
import type { ThreadItem } from "../src/lib/threads.js";
import type { RelaySession } from "../src/types.js";

function item(partial: Partial<RelaySession> = {}, extra: Partial<ThreadItem> = {}): ThreadItem {
  return {
    session: {
      id: partial.id ?? "ses_1",
      workspacePath: "/workspace",
      taskGoal: "Ship pricing copy",
      participants: ["human", "claude"],
      status: "completed",
      phase: "completed",
      createdAt: "2026-10-23T00:00:00.000Z",
      updatedAt: "2026-10-23T00:00:00.000Z",
      agentRuns: [],
      artifacts: [],
      decisions: [],
      collaborationRounds: [],
      events: [],
      ...partial,
    } as RelaySession,
    participants: [],
    ...extra,
  } as ThreadItem;
}

const pathFills = (svg: string) => [...svg.matchAll(/<path [^>]*fill="(#[0-9a-f]{6})"/g)].map((m) => m[1]);

describe("favicon state", () => {
  it("is idle when nothing runs and nothing waits", () => {
    assert.equal(faviconState([item(), item({ id: "ses_2" })]), "idle");
    assert.equal(faviconState([]), "idle");
  });

  it("is running while an agent works on any thread", () => {
    assert.equal(faviconState([item(), item({ id: "ses_2", status: "running" })]), "running");
    assert.equal(faviconState([item({}, { runningAgent: "claude" })]), "running");
  });

  it("stays idle for a run that is only queued: no agent is working yet", () => {
    const queued = item({ status: "running", execution: { phase: "queued" } as RelaySession["execution"] });
    assert.equal(faviconState([queued]), "idle");
  });

  it("puts a person first: needs-you outranks running", () => {
    const waiting = item({ id: "ses_w", status: "waiting_for_human" });
    assert.equal(faviconState([item({ status: "running" }), waiting]), "waiting");
  });
});

describe("Orbit favicon", () => {
  it("keeps the shipped icon when the app starts and adapts to dark tabs", () => {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    while (!existsSync(path.join(dir, "web", "public", "favicon.svg"))) dir = path.dirname(dir);
    const shipped = readFileSync(path.join(dir, "web/public/favicon.svg"), "utf8");
    assert.equal(faviconSvg("idle"), shipped);
    assert.match(shipped, /prefers-color-scheme: dark/);
    assert.deepEqual(pathFills(shipped), orbit.map(part => part.color));
    const offline = readFileSync(path.join(dir, "web/src/app/offline.html/template.html"), "utf8");
    for (const { d, color } of orbit) assert.ok(offline.includes(`d="${d}" fill="${color}"`));
  });

  it("distinguishes activity by the highlighted pair without changing the silhouette", () => {
    const running = pathFills(faviconSvg("running"));
    const waiting = pathFills(faviconSvg("waiting"));
    assert.equal(running[1], running[2]);
    assert.notEqual(running[0], running[1]);
    assert.equal(waiting[0], waiting[1]);
    assert.notEqual(waiting[1], waiting[2]);
    assert.notEqual(waiting[0], running[1]);
    for (const state of ["running", "waiting"] as const) {
      for (const { d } of orbit) assert.ok(faviconSvg(state).includes(d));
    }
  });
});
