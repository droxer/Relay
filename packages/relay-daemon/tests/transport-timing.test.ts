import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { TransportTiming } from "../src/transport-timing.js";
import { createBackendFetch } from "../src/backend-fetch.js";

test("timing keeps a dropped socket through recovery without retaining credentials", async t => {
  const ids: string[] = [];
  const server = createServer((req, res) => {
    ids.push(String(req.headers["x-relay-request-id"]));
    if (ids.length === 1) return req.socket.destroy();
    res.setHeader("Server-Timing", "app;dur=11.45");
    res.end("private response");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const timing = new TransportTiming();
  const backend = createBackendFetch(undefined, { http2: false });
  const request = () => timing.measure("poll", 0, backend, async send => {
    const res = await send(`http://127.0.0.1:${address.port}/commands?private=query`, { headers: { Authorization: "private token" } });
    return res.text();
  });
  await assert.rejects(request());
  await request();
  const snapshot = timing.snapshot();
  assert.equal(snapshot.poll.failures, 1);
  assert.equal(snapshot.poll.recoveries, 1);
  assert.equal(snapshot.poll.lastFailure?.error, "socket");
  assert.equal(snapshot.poll.lastFailure?.requestId, ids[0]);
  assert.equal(snapshot.poll.last?.requestId, ids[1]);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(snapshot.poll.last?.serverMs, 11.45);
  assert.equal(snapshot.poll.last?.reused, false);
  assert.doesNotMatch(JSON.stringify(snapshot), /private|token|query/);
});

test("concurrent poll and diagnostics stay separate, cancellation is not a failure", async () => {
  const timing = new TransportTiming();
  const ids = new Map<string, string>();
  const send: typeof fetch = async (url, init) => {
    ids.set(String(url), new Headers(init?.headers).get("X-Relay-Request-Id")!);
    if (url === "poll") await new Promise(resolve => setTimeout(resolve, 15));
    return new Response("ok");
  };
  await Promise.all([timing.measure("poll", 20000, send, fn => fn("poll")),
    timing.measure("diagnostics", 0, send, fn => fn("diagnostics"))]);
  const stop = AbortSignal.abort();
  await assert.rejects(timing.measure("poll", 0, async () => { throw stop.reason; }, fn => fn("cancel", { signal: stop })));
  const { poll, diagnostics } = timing.snapshot();
  assert.equal(poll.requests, 1);
  assert.equal(poll.last?.requestId, ids.get("poll"));
  assert.equal(diagnostics.last?.requestId, ids.get("diagnostics"));
  assert.equal(poll.failures, 0);
});

test("HTTP/1 poll failures retire only the poll pool and never replay a POST", async t => {
  const dispatchers: unknown[] = [];
  const send = createBackendFetch(undefined, { http2: false });
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit & { dispatcher: unknown }) => {
    dispatchers.push(init.dispatcher);
    if (dispatchers.length === 2) throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
    return new Response();
  });
  const base = "https://relay.test/api/v1/daemon-nodes/computer";
  await send(base + "/transport", { method: "POST" });
  await assert.rejects(send(base + "/commands"));
  await send(base + "/commands");
  await send(base + "/transport", { method: "POST" });
  assert.equal(dispatchers.length, 4);
  assert.notEqual(dispatchers[0], dispatchers[1]);
  assert.notEqual(dispatchers[1], dispatchers[2]);
  assert.equal(dispatchers[0], dispatchers[3]);
});

test("slow links borrow from long polls for three successes without extending deadlines", async () => {
  const timing = new TransportTiming();
  const stalled = async () => { throw new DOMException("timeout", "TimeoutError"); };
  await assert.rejects(timing.measure("poll", 20000, stalled, fn => fn("poll")));
  assert.deepEqual(timing.pollBudget(0, 12000), { waitMs: 0, timeoutMs: 2000 });
  assert.deepEqual(timing.pollBudget(1000, 12000), { waitMs: 1000, timeoutMs: 3000 });
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(timing.pollBudget(20000, 12000), { waitMs: 15000, timeoutMs: 25000 });
    await timing.measure("poll", 15000, async () => new Response(), fn => fn("poll"));
  }
  assert.deepEqual(timing.pollBudget(20000, 12000), { waitMs: 20000, timeoutMs: 25000 });
});

test("a gap between load samples reuses a connection without a server timeout hint", async t => {
  const sockets = new Set();
  const server = createServer((req, res) => {
    sockets.add(req.socket);
    res.setHeader("Connection", "keep-alive");
    res.end("ok");
  });
  server.keepAliveTimeout = 25_000;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const send = createBackendFetch(undefined, { http2: false });
  const load = async () => {
    const response = await send(`http://127.0.0.1:${address.port}/daemon-nodes/node/load`, { method: "POST" });
    assert.equal(response.headers.get("keep-alive"), null);
    assert.equal(await response.text(), "ok");
  };
  await load();
  await new Promise(resolve => setTimeout(resolve, 5100));
  await load();
  assert.equal(sockets.size, 1);
});
