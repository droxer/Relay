import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  apiJson,
  answerPermissionRequest,
  renameSession,
  archiveSession,
  setThreadPermissionMode,
  cancelRun,
  getSession,
  getTask,
  listSessionSummaries,
  listTasks,
  RelayApiError,
  RelayApiShapeError,
} from "../src/api.js";
import { listConnectionProviders, listConnections } from "../src/api-client/connections.js";

const originalFetch = globalThis.fetch;
const stamp = "2026-10-15T00:00:00Z";

function respondWith(body: unknown, status = 200): void {
  globalThis.fetch = (async () => new Response(
    body === undefined ? "" : JSON.stringify(body),
    { status, headers: { "Content-Type": "application/json" } },
  )) as typeof fetch;
}

function sessionSummary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "ses_1",
    taskGoal: "Ship it",
    status: "completed",
    phase: "done",
    workspacePath: "/workspace",
    artifactCount: 0,
    runCount: 1,
    eventCount: 3,
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides,
  };
}

function session(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...sessionSummary(),
    participants: [],
    agentRuns: [],
    artifacts: [],
    decisions: [],
    collaborationRounds: [],
    events: [],
    ...overrides,
  };
}

function task(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "task_1",
    title: "Write the report",
    description: "",
    priority: "normal",
    status: "todo",
    isRoutine: false,
    linkedSessionIds: [],
    createdAt: stamp,
    updatedAt: stamp,
    eventCount: 0,
    activityCount: 0,
    ...overrides,
  };
}

/** Run `call` and return the shape error it must reject with. */
async function shapeError(call: () => Promise<unknown>): Promise<RelayApiShapeError> {
  try {
    await call();
  } catch (error) {
    assert.ok(error instanceof RelayApiShapeError, `expected a RelayApiShapeError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the call to reject");
}

describe("API response shape validation", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("uses a cached list page on 304, including its older-page cursor", async () => {
    const cache = {};
    const page = { sessions: [sessionSummary()], nextCursor: "older" };
    globalThis.fetch = async () => new Response(JSON.stringify(page), { headers: { ETag: 'W/"head"' } });
    const first = await listSessionSummaries(undefined, { limit: 20 }, cache);
    globalThis.fetch = async (input, init) => {
      assert.equal(new URL(String(input), "http://relay.local").searchParams.get("relayRevision"), 'W/"head"');
      assert.equal(new Headers(init?.headers).get("If-None-Match"), null);
      return new Response(null, { status: 304 });
    };
    assert.equal(await listSessionSummaries(undefined, { limit: 20 }, cache), first);
    assert.equal(first.nextCursor, "older");
  });

  it("reuses verified rows across reordering and rejects mismatched or cross-scope rows", async () => {
    const cache = {};
    const baseRevision = 'W/"head"';
    const first = sessionSummary();
    const second = sessionSummary({ id: "ses_2" });
    globalThis.fetch = async () => Response.json({ sessions: [first, second] }, { headers: { ETag: baseRevision } });
    const page = await listSessionSummaries(undefined, { limit: 20 }, cache);
    globalThis.fetch = async input => {
      assert.equal(new URL(String(input), "http://relay.local").searchParams.get("relayRows"), "1");
      return Response.json({ sessions: [1, { ...first, title: "Updated" }],
        baseRevision, nextCursor: "new", homeTaskNeedsYou: 4 }, { headers: { ETag: 'W/"second"' } });
    };
    const next = await listSessionSummaries(undefined, { limit: 20 }, cache);
    assert.equal(next.sessions[0], page.sessions[1]);
    assert.equal(next.sessions[1].title, "Updated");
    assert.equal(next.nextCursor, "new");
    assert.equal(next.homeTaskNeedsYou, 4);
    respondWith({ sessions: [0], baseRevision });
    await assert.rejects(listSessionSummaries(undefined, { limit: 20 }, cache), RelayApiShapeError);
    respondWith({ sessions: [99], baseRevision: 'W/"second"' });
    await assert.rejects(listSessionSummaries(undefined, { limit: 20 }, cache), RelayApiShapeError);
    respondWith({ sessions: [0], baseRevision: 'W/"second"' });
    await assert.rejects(listSessionSummaries(undefined, { limit: 20, projectId: "other" }, cache), RelayApiShapeError);
  });

  it("reconstructs a compact transcript from cached events and retains it on 304", async () => {
    const cache = {};
    const firstEvent = { id: "one", type: "agent.completed", runId: "run", agentLog: "previous output" };
    const secondEvent = { id: "two", type: "session.queue" };
    const firstRevision = "a".repeat(64);
    const secondRevision = "b".repeat(64);
    const snapshot = session({ agentRuns: [{ id: "run" }] });
    globalThis.fetch = async (input) => {
      assert.match(String(input), /\?view=transcript&window=compact$/);
      return new Response(JSON.stringify({
        ...snapshot, events: [firstEvent], eventCount: 51, eventStart: 50, eventOffset: 50, eventsRevision: firstRevision,
      }), { headers: { ETag: 'W/"first"' } });
    };
    const first = await getSession("ses_1", undefined, cache);
    assert.equal(first.agentRuns[0].agentLog, "previous output");

    globalThis.fetch = async (input, init) => {
      const { searchParams } = new URL(String(input), "http://relay.local");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("If-None-Match"), null);
      assert.equal(headers.get("X-Relay-Thread-Events"), null);
      assert.equal(searchParams.get("relayRevision"), 'W/"first"');
      assert.equal(searchParams.get("relayEvents"), `50:1:${firstRevision}`);
      return new Response(JSON.stringify({
        ...snapshot, events: [secondEvent], eventCount: 52, eventStart: 50, eventOffset: 51, eventsRevision: secondRevision,
      }), { headers: { ETag: 'W/"second"' } });
    };
    const second = await getSession("ses_1", undefined, cache);
    assert.deepEqual(second.events, [firstEvent, secondEvent]);
    assert.equal(second.events[0], first.events[0]);
    assert.equal(second.agentRuns[0].agentLog, "previous output");

    globalThis.fetch = async () => new Response(null, { status: 304 });
    assert.equal(await getSession("ses_1", undefined, cache), second);
  });

  it("reuses only the verified artifact prefix from the last HTTP snapshot", async () => {
    const cache = {};
    const revision = "c".repeat(64);
    respondWith(session({ artifacts: [{ id: "first" }], artifactsRevision: revision, artifactOffset: 0, artifactTotal: 1 }));
    const first = await getSession("ses_1", undefined, cache);
    globalThis.fetch = async input => {
      assert.equal(new URL(String(input), "http://relay.local").searchParams.get("relayArtifacts"), "1:" + revision);
      return Response.json(session({
        artifacts: [{ id: "second" }], artifactsRevision: "d".repeat(64), artifactOffset: 1, artifactTotal: 2,
      }));
    };
    const next = await getSession("ses_1", undefined, cache);
    assert.equal(next.artifacts[0], first.artifacts[0]);
    assert.equal(next.artifacts[1].id, "second");
    respondWith(session({ artifacts: [], artifactsRevision: revision, artifactOffset: 3, artifactTotal: 3 }));
    await assert.rejects(getSession("ses_1", undefined, cache), /artifact suffix/);
  });

  it("restores validated run and round prefixes on reads and mutations", async () => {
    const cache = {};
    const historyRevision = "1:1:" + "c".repeat(64);
    respondWith(session({ historyRevision, agentRuns: [{ id: "old" }, { id: "running" }],
      collaborationRounds: [{ roundId: "first" }, { roundId: "last" }] }));
    await getSession("ses_1", undefined, cache);
    const suffix = session({ historyRevision, historyOffset: [1, 1], agentRuns: [{ id: "updated" }],
      collaborationRounds: [{ roundId: "new" }] });
    globalThis.fetch = async input => {
      assert.equal(new URL(String(input), "http://relay.local").searchParams.get("relayHistory"), historyRevision);
      return Response.json(suffix);
    };
    const write = await cancelRun("ses_1", undefined, undefined, false, undefined, cache);
    assert.deepEqual(write.agentRuns.map(r => r.id), ["old", "updated"]);
    const read = await getSession("ses_1", undefined, cache);
    assert.deepEqual(read.collaborationRounds.map(r => r.roundId), ["first", "new"]);
    respondWith({ ...suffix, historyOffset: [2, 1] });
    await assert.rejects(getSession("ses_1", undefined, cache), /history prefix/);
  });

  it("reassembles a verified middle when the recent window slides", async () => {
    const cache = {};
    const eventsRevision = "a".repeat(64);
    const tailRevision = "52:2:" + "b".repeat(64);
    respondWith(session({ eventStart: 50, eventOffset: 50, eventsRevision, tailRevision, eventCount: 54,
      events: ["old", "before", "one", "two"].map(id => ({ id })) }));
    await getSession("ses_1", undefined, cache);
    const delta = session({ eventStart: 51, eventCount: 55, eventReuse: tailRevision,
      events: [{ id: "changed" }, { id: "new" }] });
    globalThis.fetch = async (input, init) => {
      assert.equal(new URL(String(input), "http://relay.local").searchParams.get("relayTail"), tailRevision);
      return Response.json(init?.method === "POST" ? delta : { ...delta, eventOffset: 51, eventsRevision });
    };
    for (const result of [await cancelRun("ses_1", undefined, undefined, false, undefined, cache),
      await getSession("ses_1", undefined, cache)]) {
      assert.deepEqual(result.events.map(e => e.id), ["changed", "one", "two", "new"]);
    }
    respondWith(delta);
    await assert.rejects(cancelRun("ses_1", undefined, undefined, false, undefined, cache), /event overlap/);
  });

  it("restores only contiguous mutation events from the validated window", async () => {
    const cache = {};
    const eventsRevision = "a".repeat(64);
    respondWith(session({ eventStart: 50, eventOffset: 50, eventsRevision, eventCount: 51, events: [{ id: "cached" }] }));
    await getSession("ses_1", undefined, cache);
    globalThis.fetch = async input => {
      assert.equal(new URL(String(input), "http://relay.local").searchParams.get("relayEvents"), "50:1:" + eventsRevision);
      return Response.json(session({ eventStart: 50, eventOffset: 51, eventCount: 52, events: [{ id: "new" }] }));
    };
    const write = await cancelRun("ses_1", undefined, undefined, false, undefined, cache);
    assert.deepEqual(write.events.map(e => e.id), ["cached", "new"]);
    for (const updated of [
      await renameSession("ses_1", "new", undefined, cache),
      await archiveSession("ses_1", undefined, cache),
      await answerPermissionRequest("ses_1", "req", { decision: "allow" }, cache),
      await setThreadPermissionMode("ses_1", "ask", cache),
    ]) assert.deepEqual(updated.events.map(e => e.id), ["cached", "new"]);
    respondWith(session({ eventStart: 50, eventOffset: 52, eventCount: 52 }));
    await assert.rejects(cancelRun("ses_1", undefined, undefined, false, undefined, cache), /event prefix/);
  });

  it("restores a compact Stop from its validated artifact collection", async () => {
    const revision = "a".repeat(64);
    const cache = {};
    respondWith(session({ artifacts: [{ id: "one", agentRunId: "run" }], artifactsRevision: revision, artifactOffset: 0, artifactTotal: 1 }));
    const first = await getSession("ses_1", undefined, cache);
    respondWith(session({ artifacts: undefined, agentRuns: [{ id: "run" }], unchangedArtifacts: revision, deriveArtifactIds: true }));
    const result = await cancelRun("ses_1", undefined, undefined, false, undefined, cache);
    assert.equal(result.artifacts, first.artifacts);
    assert.deepEqual(result.agentRuns[0].artifactIds, ["one"]);
    respondWith(session({ unchangedArtifacts: "b".repeat(64) }));
    await assert.rejects(cancelRun("ses_1", undefined, undefined, false, undefined, cache), /validated artifact/);
  });

  describe("session list", () => {
    it("accepts a valid list, including items without optional fields", async () => {
      const body = { sessions: [sessionSummary(), sessionSummary({ id: "ses_2", title: "Named", archived: true })] };
      respondWith(body);
      assert.deepEqual(await listSessionSummaries(), body);
    });

    it("tolerates fields the client does not know yet", async () => {
      respondWith({ sessions: [sessionSummary({ somethingNew: { nested: true } })], cursor: "next" });
      const result = await listSessionSummaries();
      assert.equal(result.sessions.length, 1);
    });

    it("names the endpoint and the offending item field", async () => {
      respondWith({ sessions: [sessionSummary(), sessionSummary({ updatedAt: 1760486400 })] });
      const error = await shapeError(() => listSessionSummaries());
      assert.equal(error.endpoint, "GET /threads?view=summary");
      assert.equal(error.field, "sessions[1].updatedAt");
      assert.equal(error.status, 200);
      assert.equal(error.code, "invalid_response_shape");
      assert.match(error.message, /GET \/threads\?view=summary/);
      assert.match(error.message, /sessions\[1\]\.updatedAt should be a string, got a number/);
    });

    it("rejects an item that is not an object", async () => {
      respondWith({ sessions: [sessionSummary(), null] });
      const error = await shapeError(() => listSessionSummaries());
      assert.equal(error.field, "sessions[1]");
    });

    it("rejects a list that is not an array", async () => {
      respondWith({ sessions: { ses_1: sessionSummary() } });
      const error = await shapeError(() => listSessionSummaries());
      assert.equal(error.field, "sessions");
      assert.match(error.message, /sessions should be an array, got an object/);
    });

    it("rejects a bare array body", async () => {
      respondWith([sessionSummary()]);
      const error = await shapeError(() => listSessionSummaries());
      assert.equal(error.field, "response");
    });
  });

  describe("single session", () => {
    it("accepts a valid session", async () => {
      respondWith(session({ title: "Named" }));
      const result = await getSession("ses_1");
      assert.equal(result.id, "ses_1");
    });

    it("rejects a session whose event log is missing", async () => {
      const body = session();
      delete body.events;
      respondWith(body);
      const error = await shapeError(() => getSession("ses 1"));
      assert.equal(error.endpoint, "GET /threads/ses%201");
      assert.equal(error.field, "events");
      assert.match(error.message, /events should be an array, got nothing/);
    });

    it("rejects a session without an id", async () => {
      respondWith(session({ id: null }));
      const error = await shapeError(() => getSession("ses_1"));
      assert.equal(error.field, "id");
    });

    it("rejects an empty body", async () => {
      respondWith(undefined);
      const error = await shapeError(() => getSession("ses_1"));
      assert.equal(error.field, "response");
    });

    it("still reports a failed request as the HTTP error, not a shape error", async () => {
      respondWith({ detail: "Thread not found" }, 404);
      await assert.rejects(getSession("ses_1"), (error: unknown) => {
        assert.ok(error instanceof RelayApiError);
        assert.ok(!(error instanceof RelayApiShapeError));
        assert.equal(error.status, 404);
        return true;
      });
    });
  });

  describe("task list", () => {
    it("accepts a valid list", async () => {
      const body = { tasks: [task(), task({ id: "task_2", isRoutine: true, routineState: "active" })], flowPolicy: { wipLimit: 3, scope: "user" } };
      respondWith(body);
      assert.deepEqual(await listTasks(), body);
    });

    it("names the offending task field", async () => {
      respondWith({ tasks: [task(), task(), task({ status: undefined })] });
      const error = await shapeError(() => listTasks());
      assert.equal(error.endpoint, "GET /tasks?view=summary");
      assert.equal(error.field, "tasks[2].status");
    });

    it("rejects a task whose linked sessions are not a list", async () => {
      respondWith({ tasks: [task({ linkedSessionIds: "ses_1" })] });
      const error = await shapeError(() => listTasks());
      assert.equal(error.field, "tasks[0].linkedSessionIds");
    });

    it("rejects a list that is not an array", async () => {
      respondWith({ tasks: null });
      const error = await shapeError(() => listTasks());
      assert.equal(error.field, "tasks");
      assert.match(error.message, /tasks should be an array, got null/);
    });
  });

  describe("single task", () => {
    it("accepts a valid task", async () => {
      respondWith({ ...task(), events: [], activity: [] });
      const result = await getTask("task_1");
      assert.equal(result.title, "Write the report");
    });

    it("rejects a malformed task and names its endpoint", async () => {
      respondWith(task({ title: 7 }));
      const error = await shapeError(() => getTask("task/1"));
      assert.equal(error.endpoint, "GET /tasks/task%2F1");
      assert.equal(error.field, "title");
    });
  });

  describe("connections", () => {
    it("reports a body without its list instead of handing the composer undefined", async () => {
      respondWith({});
      const error = await shapeError(listConnections);
      assert.equal(error.endpoint, "GET /connections");
      assert.equal(error.field, "connections");
    });

    it("passes a provider list through", async () => {
      respondWith({ providers: [] });
      assert.deepEqual(await listConnectionProviders(), { providers: [] });
    });
  });

  describe("apiJson without a guard", () => {
    it("passes the body through unchecked, as before", async () => {
      respondWith({ anything: [1, 2, 3] });
      assert.deepEqual(await apiJson("/whatever"), { anything: [1, 2, 3] });
    });

    it("rethrows a guard's own bugs unchanged", async () => {
      respondWith({ ok: true });
      const bug = new TypeError("guard bug");
      await assert.rejects(apiJson("/whatever", { guard: () => { throw bug; } }), (error) => error === bug);
    });
  });
});
