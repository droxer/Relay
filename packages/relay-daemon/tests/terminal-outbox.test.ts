import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { postJsonWithRetry } from "../src/backend-transport.js";
import { TerminalOutbox } from "../src/terminal-outbox.js";

function countReportReads(t: TestContext, directory: string): () => number {
  const original = fs.readFileSync;
  let count = 0;
  const reader = t.mock.method(fs, "readFileSync", (path: unknown, ...options: unknown[]) => {
    if (typeof path === "string" && path.startsWith(directory) && path.endsWith(".json")) count++;
    return Reflect.apply(original, fs, [path, ...options]);
  });
  syncBuiltinESMExports();
  t.after(() => { reader.mock.restore(); syncBuiltinESMExports(); });
  return () => count;
}

for (const batching of [false, true]) {
  test(`accepted output only reads the payload once after restart (batching=${batching})`, async t => {
    const root = mkdtempSync(join(tmpdir(), "relay-outbox-receipt-reads-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const outbox = new TerminalOutbox(root);
    const events = [
      { type: "run.output", commandId: "cmd", leaseId: "lease", sequence: 4, text: "one" },
      { type: "run.output.batch", commandId: "cmd", leaseId: "lease", entries: [{ sequence: 7 }, { sequence: 12 }] },
      { type: "run.collaboration", commandId: "cmd", leaseId: "lease", sequence: 23, collaboration: {} },
      { type: "run.output", commandId: "legacy", leaseId: "lease", text: "unsequenced" },
      { type: "run.output.batch", commandId: "legacy", leaseId: "lease", entries: [] },
    ];
    await Promise.all(events.map(event => outbox.capture(event)));
    const restarted = new TerminalOutbox(root);
    restarted.negotiate(true, batching);
    const reads = countReportReads(t, root);
    const sent: unknown[] = [];
    await restarted.replay(async (url, init) => {
      if (String(url).endsWith("/reports")) {
        const { reports } = JSON.parse(String(init?.body)) as {
          reports: { id: string; digest: string; body: string }[];
        };
        for (const report of reports) sent.push(JSON.parse(report.body));
        return Response.json({ receipts: reports.map(({ id, digest }) => ({ id, digest, status: 200 })) });
      }
      sent.push(JSON.parse(String(init?.body)));
      return new Response("{}", { headers: new Headers(init?.headers) });
    }, "http://backend/events", "token");
    assert.equal(restarted.status().pending, 0);
    assert.equal(restarted.status().accepted, events.length);
    assert.deepEqual(restarted.status().positions, [{ commandId: "cmd", sequence: 23 }]);
    assert.equal(reads(), events.length);
    for (const event of events) assert.ok(sent.some(item =>
      JSON.stringify(item) === JSON.stringify({ ...event, replayed: true })));
  });
}

test("capturing output never reads back a synchronously saved or already retained report", async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-outbox-capture-reads-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outbox = new TerminalOutbox(root);
  const reads = countReportReads(t, root);
  const event = { type: "run.output", commandId: "cmd", leaseId: "lease", sequence: 4, text: "chunk" };
  const first = outbox.capture(event);
  const pendingDuplicate = outbox.capture({ ...event, text: "different text" });
  await Promise.all([first, pendingDuplicate]);
  await outbox.capture(event);
  await outbox.capture({ ...event, sequence: 5, text: "x".repeat(4 * 1024 * 1024) });
  assert.equal(reads(), 0);
  assert.equal(new TerminalOutbox(root).pending()[0].event.text, event.text);
});

test("live completion retries send the durable payload without encoding the original report again", async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-outbox-large-completion-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outbox = new TerminalOutbox(root);
  outbox.negotiate(true, true);
  const event = {
    type: "run.completed", commandId: "cmd", leaseId: "lease", exitCode: 0,
    generatedFiles: ["YWFh", "YmJi", "Y2Nj", "ZGRk"].map((base64, index) => ({
      relativePath: `file-${index}.txt`, bytes: 810_000, contentBase64: base64.repeat(270_000),
    })),
  };
  const stringify = JSON.stringify;
  let originalEncodings = 0;
  t.mock.method(JSON, "stringify", (value: unknown, ...options: unknown[]) => {
    if (value === event) originalEncodings++;
    return Reflect.apply(stringify, JSON, [value, ...options]);
  });
  const requests: string[] = [];
  const send = outbox.wrapFetch(async (_url, init) => {
    const data = String(init?.body);
    const headers = new Headers(init?.headers);
    const key = headers.get("X-Relay-Report-Id");
    assert.ok(key);
    assert.equal(data, readFileSync(join(root, `${key}.json`), "utf8"));
    assert.equal(headers.get("X-Relay-Report-Digest"), createHash("sha256").update(data).digest("hex"));
    requests.push(data);
    return new Response(null, { status: requests.length === 1 ? 503 : 200, headers });
  });

  await postJsonWithRetry(send, "http://backend/events", event, "token");
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  const completion = JSON.parse(requests[0]!);
  assert.equal(completion.lastOutputSequence, -1);
  assert.equal(completion.generatedFiles.length, 4);
  assert.equal(completion.generatedFiles[1].contentBase64.length, 1_080_000);
  assert.equal(completion.generatedFiles[2].snapshotSkipped, "too-large");
  assert.equal(outbox.status().pending, 0);
  assert.equal(originalEncodings, 1, "only the initial payload size check encodes the original report");
});

for (const [name, agentLog, escapeChecks] of [
  ["oversized body", "x".repeat(2 * 1024 * 1024), 0],
  ["oversized encoded batch entry", 'é"'.repeat(440_000), 1],
] as const) {
  test(`batch replay sends an ${name} individually with one report encoding`, async t => {
    const root = mkdtempSync(join(tmpdir(), "relay-outbox-large-replay-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { key } = new TerminalOutbox(root).retain({
      type: "run.completed", commandId: "cmd", leaseId: "lease", exitCode: 0, agentLog,
    });
    const retained = readFileSync(join(root, `${key}.json`), "utf8");
    const restarted = new TerminalOutbox(root);
    restarted.negotiate(true, true);
    const stringify = JSON.stringify;
    let reportEncodings = 0;
    let batchEncodings = 0;
    t.mock.method(JSON, "stringify", (value: unknown, ...options: unknown[]) => {
      if (value === retained) batchEncodings++;
      if (value && typeof value === "object" && "type" in value && value.type === "run.completed") reportEncodings++;
      return Reflect.apply(stringify, JSON, [value, ...options]);
    });
    let sent = 0;
    await restarted.replay(async (url, init) => {
      assert.equal(String(url), "http://backend/events");
      assert.equal(init?.body, retained);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("X-Relay-Report-Id"), key);
      assert.equal(headers.get("X-Relay-Report-Digest"), createHash("sha256").update(retained).digest("hex"));
      sent++;
      return new Response(null, { headers });
    }, "http://backend/events", "token");
    assert.equal(sent, 1);
    assert.equal(restarted.status().pending, 0);
    assert.equal(reportEncodings, 1, "individual delivery reuses the body measured for the batch");
    assert.equal(batchEncodings, escapeChecks, "only potentially fitting reports need an escaped byte count");
  });
}

test("replay can receive a slow response past the former two-second deadline", async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-outbox-slow-receipt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outbox = new TerminalOutbox(root);
  outbox.negotiate(true, true);
  outbox.retain({ type: 'run.cancelled', commandId: 'command', leaseId: 'lease' });
  await outbox.replay(async (_url, init) => {
    await wait(2_150, undefined, { signal: init?.signal ?? undefined });
    const { reports } = JSON.parse(String(init?.body));
    return Response.json({ receipts: reports.map((report: { id: string; digest: string }) => ({ ...report, status: 200 })) });
  }, 'http://backend/events', 'token');
  assert.equal(outbox.status().pending, 0);
});

test("an in-flight replay batch owns its reports until receipt processing finishes", async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-outbox-batch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outbox = new TerminalOutbox(root);
  outbox.negotiate(true, true);
  const event = { type: 'run.cancelled', commandId: 'command', leaseId: 'lease' };
  outbox.retain(event);
  let started!: () => void;
  const sending = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const replay = outbox.replay(async (_url, init) => {
    started();
    await gate;
    const { reports } = JSON.parse(String(init?.body));
    return Response.json({ receipts: reports.map((report: { id: string; digest: string }) => ({ ...report, status: 200 })) });
  }, 'http://backend/events', 'token');
  await sending;
  try {
    const response = await outbox.wrapFetch(async () => {
      assert.fail('the live sender duplicated a report already in flight');
    })('http://backend/events', { method: 'POST', body: JSON.stringify(event) });
    assert.equal(response.status, 503);
  } finally {
    finish();
    await replay;
  }
  assert.equal(outbox.status().pending, 0);
});

for (const batching of [false, true]) {
  test(`replay skips a live report in flight (batching=${batching})`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'relay-outbox-inflight-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const outbox = new TerminalOutbox(root);
    outbox.negotiate(batching, batching);
    const event = { type: 'run.cancelled', commandId: 'cmd', leaseId: 'lease' };
    let started!: () => void;
    const sending = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    let sends = 0;
    const live = outbox.wrapFetch(async () => {
      sends++;
      started();
      await gate;
      return Response.json({ error: 'temporary' }, { status: 503 });
    });
    const request = { method: 'POST', body: JSON.stringify(event) };
    const first = live('http://backend/events', request);
    await sending;
    try {
      await outbox.replay(async () => {
        sends++;
        return Response.json({}, { status: 503 });
      }, 'http://backend/events', 'token');
      assert.equal(sends, 1, 'replay must not overlap the live sender');
      const duplicate = await live('http://backend/events', request);
      assert.equal(duplicate.status, 503, 'redelivery can retry without waiting on another request');
      finish();
      const response = await first;
      assert.equal(sends, 1, 'live redelivery must share the same sender');
      assert.deepEqual(await response.json(), { error: 'temporary' });
      assert.equal(new TerminalOutbox(root).status().pending, 1, 'failed delivery remains durable');
      await assert.rejects(outbox.wrapFetch(async () => { throw new Error('offline'); })(
        'http://backend/events', request), /offline/);
      const accepted = await outbox.wrapFetch(async (_url, init) => new Response('{}', {
        headers: new Headers(init?.headers),
      }))('http://backend/events', request);
      assert.equal(accepted.status, 200, 'a failed sender must release the record for retry');
      assert.equal(outbox.status().pending, 0);
    } finally {
      finish();
      await first;
    }
  });
}

for (const delivery of ['live', 'batch'] as const) {
  test(`${delivery} quarantine preserves the original rejection across restart and explicit retry`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'relay-rejection-detail-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const event = { type: 'run.cancelled', commandId: 'cmd', leaseId: 'lease', runId: 'run' };
    const outbox = new TerminalOutbox(root);
    if (delivery === 'live') {
      await outbox.wrapFetch(async () => Response.json({ detail: 'Cancellation owner mismatch.' }, { status: 400 }))(
        'http://backend/events', { method: 'POST', body: JSON.stringify(event) });
    } else {
      outbox.negotiate(true, true);
      outbox.retain(event);
      await outbox.replay(async (_url, init) => {
        const { reports } = JSON.parse(String(init?.body));
        return Response.json({ receipts: reports.map((report: { id: string; digest: string }) => ({
          id: report.id, digest: report.digest, status: 400, detail: 'Cancellation owner mismatch.',
        })) });
      }, 'http://backend/events', 'token');
    }
    const restarted = new TerminalOutbox(root);
    const [summary] = restarted.summaries();
    assert.equal(summary.rejection?.status, 400);
    assert.match(summary.rejection?.detail ?? '', /Cancellation owner mismatch/);
    assert.ok(summary.rejection?.at);
    let sends = 0;
    const response = await restarted.wrapFetch(async () => { sends++; return new Response('{}'); })(
      'http://backend/events', { method: 'POST', body: JSON.stringify(event) });
    assert.equal(response.status, 409);
    assert.match(await response.text(), /400.*Cancellation owner mismatch/);
    assert.equal(sends, 0);
    restarted.retryQuarantined(summary.id, 'test-operator');
    await restarted.replay(async () => { sends++; return new Response('{}'); }, 'http://backend/events', 'token');
    assert.equal(sends, 1);
    assert.equal(restarted.status().pending, 0);
    const audit = readdirSync(root).find(name => name.endsWith('.audit'))!;
    const intervention = JSON.parse(readFileSync(join(root, audit), 'utf8'));
    assert.equal(intervention.rejection.status, 400, 'retry must not erase the original refusal evidence');
    assert.match(intervention.rejection.detail, /Cancellation owner mismatch/);
  });
}

test('legacy quarantine markers remain isolated with an honest unknown reason', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-legacy-rejection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outbox = new TerminalOutbox(root);
  const record = outbox.retain({ type: 'run.cancelled', commandId: 'cmd' });
  writeFileSync(join(root, `${record.key}.rejected`), '400');
  const restarted = new TerminalOutbox(root);
  assert.equal(restarted.summaries()[0].rejection?.status, 400);
  assert.match(restarted.summaries()[0].rejection?.detail ?? '', /not recorded/i);
  assert.equal(JSON.parse(readFileSync(join(root, `${record.key}.json`), 'utf8')).commandId, 'cmd');
});

test('rejection diagnostics are bounded and safe to display in a terminal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-rejection-safe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outbox = new TerminalOutbox(root);
  await outbox.wrapFetch(async () => new Response('\u001b[31mblocked\n' + 'x'.repeat(10000), { status: 400 }))(
    'http://backend/events', { method: 'POST', body: JSON.stringify({ type: 'run.cancelled', commandId: 'cmd' }) });
  const rejection = new TerminalOutbox(root).summaries()[0].rejection!;
  assert.ok(rejection.detail.length <= 201);
  assert.doesNotMatch(rejection.detail, /\p{Cc}/u);
  assert.equal(outbox.quarantined('cmd', 'other-lease'), undefined, 'a different lease has its own report');
  const report = outbox.quarantined('cmd')!;
  assert.equal(report.status, 400);
  assert.equal(report.reportId, outbox.summaries()[0].id);
});

test("terminal result survives failed delivery and daemon restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-outbox-"));
  try {
    const event = { type: "run.completed", commandId: "cmd", leaseId: "lease", runId: "run", exitCode: 0 };
    const outbox = new TerminalOutbox(root);
    const offline = outbox.wrapFetch(async () => { throw new Error("offline"); });
    await assert.rejects(offline("http://backend/events", { method: "POST", body: JSON.stringify(event) }));
    const restarted = new TerminalOutbox(root);
    const received: unknown[] = [];
    await restarted.replay(async (_url, init) => {
      received.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: 200 });
    }, "http://backend/events", "token");
    assert.deepEqual(received, [event]);
    assert.equal(restarted.pending().length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("first terminal result wins and transient HTTP rejection retains evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-outbox-"));
  try {
    const outbox = new TerminalOutbox(root);
    const event = { type: "run.completed", commandId: "cmd", leaseId: "lease", exitCode: 0 };
    const send = outbox.wrapFetch(async () => new Response("unavailable", { status: 503 }));
    await send("http://backend/events", { method: "POST", body: JSON.stringify(event) });
    await send("http://backend/events", { method: "POST", body: JSON.stringify({ ...event, type: "run.failed" }) });
    assert.deepEqual(outbox.pending()[0].event, event);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("output survives restart and replays in order after priority terminal evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-output-outbox-"));
  try {
    const outbox = new TerminalOutbox(root);
    const output = (sequence: number) => ({ type: "run.output.batch", commandId: "cmd", leaseId: "lease",
      runId: "run", entries: [{ stream: "stdout", text: `chunk-${sequence}`, sequence }] });
    outbox.retain(output(1));
    outbox.retain(output(0));
    outbox.retain({ type: "run.completed", commandId: "cmd", leaseId: "lease", runId: "run" });
    await outbox.flush();
    const restarted = new TerminalOutbox(root);
    const received: unknown[] = [];
    await restarted.replay(async (_url, init) => {
      const event = JSON.parse(String(init?.body));
      received.push(event.entries?.[0]?.sequence ?? event.type);
      return new Response("{}", { status: 200 });
    }, "http://backend/events", "token");
    assert.deepEqual(received, ["run.completed", 0, 1]);
    assert.equal(restarted.pending().length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("replay does not skip failed output but still attempts terminal delivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-output-order-"));
  try {
    const outbox = new TerminalOutbox(root);
    for (const sequence of [0, 1]) outbox.retain({ type: "run.output.batch", commandId: "cmd", leaseId: "lease",
      entries: [{ stream: "stdout", text: "chunk", sequence }] });
    outbox.retain({ type: "run.completed", commandId: "cmd", leaseId: "lease" });
    let attempts = 0;
    await outbox.replay(async () => { attempts++; return new Response("offline", { status: 503 }); }, "http://backend/events", "token");
    assert.equal(attempts, 2);
    assert.equal(outbox.pending().length, 3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("output quota preserves existing evidence and still allows terminal results", () => {
  const root = mkdtempSync(join(tmpdir(), "relay-output-quota-"));
  try {
    const completed: string[] = [];
    const outbox = new TerminalOutbox(root, id => completed.push(id), 300);
    assert.throws(() => outbox.retain({ type: "run.output", commandId: "cmd", sequence: 0, text: "full".repeat(200) }), /limit exceeded/);
    outbox.retain({ type: "run.failed", commandId: "cmd", error: "storage limit" });
    assert.deepEqual(completed, ["cmd"]);
    assert.equal(outbox.pending().length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

 test("live retry preserves output after replay has finalized the command", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-late-output-"));
  try {
    const outbox = new TerminalOutbox(root);
    const output = { type: "run.output", commandId: "cmd", leaseId: "lease", sequence: 0, text: "chunk" };
    outbox.retain(output);
    outbox.retain({ type: "run.completed", commandId: "cmd", leaseId: "lease" });
    let terminal = false;
    const received: string[] = [];
    const backend: typeof fetch = async (_url, init) => {
      const event = JSON.parse(String(init?.body));
      if (event.type === "run.completed") terminal = true;
      else if (!terminal || event.replayed === true) received.push(event.text);
      return new Response("{}", { status: 200 });
    };
    await outbox.replay(async (url, init) => JSON.parse(String(init?.body)).type === "run.output"
      ? new Response("unavailable", { status: 503 }) : backend(url, init), "http://backend/events", "token");
    assert.equal(terminal, true);
    await outbox.wrapFetch(backend)("http://backend/events", { method: "POST", body: JSON.stringify(output) });
    assert.deepEqual(received, ["chunk"]);
    assert.equal(outbox.pending().length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("re-retaining an identity preserves the first durable payload", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-outbox-"));
  try {
    const outbox = new TerminalOutbox(root);
    const event = { type: "run.output.batch", commandId: "cmd", leaseId: "lease", entries: [{ stream: "stdout", text: "x", sequence: 3 }] };
    outbox.retain(event);
    await outbox.flush();
    const [name] = readdirSync(root).filter((file) => file.endsWith(".json"));
    // Output identity covers its sequence, so the stored copy is this event;
    // a read-back would only cost a parse on every live post.
    assert.ok(name);
    assert.deepEqual(outbox.retain({ ...event, entries: [{ stream: "stdout", text: "changed", sequence: 3 }] }).event, event);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const status of [400, 401, 403, 404, 409, 410, 422, 408, 429, 503]) {
  for (const delivery of ["live", "replay"]) {
    test(`${delivery} outbox handles HTTP ${status} preserving rejection evidence`, async () => {
      const root = mkdtempSync(join(tmpdir(), "relay-reject-"));
      try {
        const outbox = new TerminalOutbox(root, undefined, 200);
        const event = { type: "run.output", commandId: "cmd", leaseId: "lease", sequence: 0, text: "chunk" };
        const send: typeof fetch = async () => new Response("rejected", { status });
        if (delivery === "live") await outbox.wrapFetch(send)("http://backend/events", { method: "POST", body: JSON.stringify(event) });
        else { outbox.retain(event); await outbox.replay(send, "http://backend/events", "token"); }
        const retryable = [408, 429, 503].includes(status);
        assert.equal(outbox.pending().length, 1);
        if (retryable) assert.equal(outbox.status().quarantined, 0, 'transient refusals must remain replayable');
        if (!retryable) {
          await outbox.flush();
          assert.equal(new TerminalOutbox(root).pending().length, 1);
          assert.equal(outbox.status().quarantined, 1);
        }
        await outbox.flush();
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
}

test('retryable late-output lease refusal survives restart and replays without quarantine', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-late-lease-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const event = { type: 'run.output', commandId: 'cmd', leaseId: 'original-lease', sequence: 0, text: 'late output' };
  const outbox = new TerminalOutbox(root);
  const response = await outbox.wrapFetch(async () => Response.json({
    detail: 'Late output must match the completed command lease; retained for recovery.',
  }, { status: 503, headers: { 'Retry-After': '1' } }))('http://backend/events', {
    method: 'POST', body: JSON.stringify(event),
  });
  assert.equal(response.status, 503);
  await outbox.flush();
  const recovered = new TerminalOutbox(root);
  assert.equal(recovered.status().quarantined, 0);
  assert.equal(recovered.pending().length, 1);
  await recovered.replay(async (_url, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), { ...event, replayed: true });
    return new Response('{}');
  }, 'http://backend/events', 'token');
  assert.equal(recovered.pending().length, 0);
});

test("output exposes durable completion while terminal retention is synchronous", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-write-behind-"));
  try {
    const outbox = new TerminalOutbox(root);
    const output = (sequence: number) => ({ type: "run.output.batch", commandId: "cmd", leaseId: "lease",
      entries: [{ stream: "stdout", text: `chunk-${sequence}`, sequence }] });
    // The record is accounted for at once (quota, ordering, pending) and
    // lands on disk later.
    outbox.retain(output(0));
    assert.equal(outbox.pending().length, 1);
    assert.deepEqual(outbox.retain(output(0)).event, output(0));
    await outbox.flush();
    assert.equal(readdirSync(root).filter((name) => name.endsWith(".json")).length, 1);
    assert.equal(outbox.pending().length, 1);
    // A terminal event is on disk before retain returns: it is the only
    // evidence the run ended.
    outbox.retain({ type: "run.completed", commandId: "cmd", leaseId: "lease" });
    assert.equal(outbox.pending().length, 2);
    // Output acknowledged while its write is still landing leaves nothing
    // behind for replay once the write completes.
    const send = outbox.wrapFetch(async () => new Response("{}", { status: 200 }));
    await send("http://backend/events", { method: "POST", body: JSON.stringify({ ...output(0), commandId: "other" }) });
    await outbox.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(outbox.pending().map((record) => record.event.type), ["run.output.batch", "run.completed"]);
    assert.equal(readdirSync(root).filter((name) => name.endsWith(".tmp")).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("running daemons notify exit only after terminal capture is durable", async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-terminal-capture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const exited: string[] = [];
  const outbox = new TerminalOutbox(root, id => exited.push(id));
  const event = { type: "run.completed", commandId: "cmd", exitCode: 0 };
  const durable = outbox.capture(event);
  assert.deepEqual(exited, []);
  assert.equal(outbox.retain({ ...event, exitCode: 1 }).event.exitCode, 0);
  assert.deepEqual(exited, []);
  await durable;
  assert.deepEqual(exited, ["cmd"]);
  assert.equal(new TerminalOutbox(root).pending()[0]?.event.exitCode, 0);
});

test("a failed capture is reported and never transmitted as durable output", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-write-error-"));
  const errors: Error[] = [];
  const outbox = new TerminalOutbox(root, undefined, undefined, error => errors.push(error));
  try {
    rmSync(root, { recursive: true });
    let sent = false;
    const send = outbox.wrapFetch(async () => { sent = true; return new Response('{}'); });
    await assert.rejects(send('http://backend/events', { method: 'POST', body: JSON.stringify({ type: 'run.output', commandId: 'cmd', sequence: 0, text: 'x' }) }));
    assert.equal(sent, false);
    assert.equal(errors.length, 1);
    assert.equal(outbox.status().persistenceFault, true);
    mkdirSync(root);
    assert.equal(new TerminalOutbox(root).pending().length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("large successful completions fit the backend body limit without losing artifact metadata", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-large-completion-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outbox = new TerminalOutbox(root);
  const files = Array.from({ length: 3 }, (_, index) => ({
    relativePath: `report-${index}.txt`, bytes: 1_100_000,
    contentBase64: Buffer.alloc(1_100_000, 65).toString("base64"),
  }));
  const event = { type: "run.completed", commandId: "cmd", exitCode: 0, generatedFiles: files };
  const send = outbox.wrapFetch(async (_url, init) => {
    assert.ok(Buffer.byteLength(String(init?.body)) < 4 * 1024 * 1024);
    const received = JSON.parse(String(init?.body));
    assert.equal(received.type, "run.completed");
    assert.equal(received.exitCode, 0);
    assert.deepEqual(received.generatedFiles.map((file: { relativePath: string }) => file.relativePath), files.map(file => file.relativePath));
    assert.ok(received.generatedFiles.some((file: { snapshotSkipped?: string }) => file.snapshotSkipped === "too-large"));
    return new Response("{}", { status: 202 });
  });
  await send("http://backend/events", { method: "POST", body: JSON.stringify(event) });
  assert.equal(outbox.pending().length, 0);
  assert.ok(files.every(file => file.contentBase64), "the caller's evidence is not mutated");
});

for (const delivery of ["live", "replay"]) {
  test(`${delivery} completion retries HTTP 413 without inline attachments and keeps its outcome`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "relay-small-body-limit-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const outbox = new TerminalOutbox(root);
    const event = { type: "run.completed", commandId: "cmd", exitCode: 0, agentLog: "Done",
      generatedFiles: [{ relativePath: "report.txt", bytes: 100, contentBase64: "YQ==" }] };
    let attempts = 0;
    const backend: typeof fetch = async (_url, init) => {
      attempts++;
      const received = JSON.parse(String(init?.body));
      if (received.generatedFiles[0].contentBase64) return new Response("too big", { status: 413 });
      assert.equal(received.type, "run.completed");
      assert.equal(received.exitCode, 0);
      assert.equal(received.generatedFiles[0].relativePath, "report.txt");
      return new Response("{}", { status: 202 });
    };
    if (delivery === "live") await outbox.wrapFetch(backend)("http://backend/events", { method: "POST", body: JSON.stringify(event) });
    else { outbox.retain(event); await outbox.replay(backend, "http://backend/events", "token"); }
    assert.equal(attempts, 2);
    assert.equal(outbox.pending().length, 0);
  });
}

for (const delivery of ["live", "replay"]) {
  test(`${delivery} preserves exit evidence when even the compact terminal payload is rejected`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "relay-terminal-rejected-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const outbox = new TerminalOutbox(root);
    const event = { type: "run.completed", commandId: "cmd", exitCode: 0, agentLog: "Done" };
    const reject: typeof fetch = async () => new Response("too big", { status: 413 });
    if (delivery === "live") {
      const response = await outbox.wrapFetch(reject)("http://backend/events", { method: "POST", body: JSON.stringify(event) });
      assert.equal(response.status, 503, "the producer must retry instead of reporting a different outcome");
    } else {
      outbox.retain(event);
      await outbox.replay(reject, "http://backend/events", "token");
    }
    const restarted = new TerminalOutbox(root);
    assert.equal(restarted.pending().length, 1);
    await restarted.replay(async (_url, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), event);
      return new Response("{}", { status: 202 });
    }, "http://backend/events", "token");
    assert.equal(restarted.pending().length, 0);
  });
}

for (const firstSender of ["live", "replay"] as const) {
  test(`${firstSender} delayed output cannot lose chunks when live delivery races replay`, async () => {
    const root = mkdtempSync(join(tmpdir(), "relay-output-race-"));
    const outbox = new TerminalOutbox(root);
    const output = (sequence: number) => ({ type: "run.output.batch", commandId: "cmd", leaseId: "lease",
      entries: [{ stream: "stdout", text: `chunk-${sequence}`, sequence }] });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const accepted: string[] = [];
    const sentSequences: number[] = [];
    let highWater = -1;
    let delayed = false;
    const backend: typeof fetch = async (_url, init) => {
      const event = JSON.parse(String(init?.body));
      sentSequences.push(...event.entries.map((entry: { sequence: number }) => entry.sequence));
      if (!delayed) {
        delayed = true;
        entered.resolve();
        await release.promise;
      }
      for (const entry of event.entries ?? []) {
        // Match the backend's per-stream sequence high-water deduplication.
        if (entry.sequence > highWater) {
          highWater = entry.sequence;
          accepted.push(entry.text);
        }
      }
      return new Response("{}");
    };
    const live = outbox.wrapFetch(backend);
    const send = (sequence: number) => live("http://backend/events", {
      method: "POST", body: JSON.stringify(output(sequence)),
    });
    let inFlight: Promise<unknown> | undefined;
    try {
      outbox.retain(output(0));
      inFlight = firstSender === "live" ? send(0) : outbox.replay(backend, "http://backend/events", "token");
      await entered.promise;
      // A later live batch must not pass the unacknowledged predecessor.
      assert.equal((await send(1)).status, 503);
      if (firstSender === "live") await outbox.replay(backend, "http://backend/events", "token");
      else assert.equal((await send(0)).status, 503);
      assert.equal((await send(2)).status, 503);
      assert.deepEqual(sentSequences, [0]);
      release.resolve();
      await inFlight;
      await outbox.replay(backend, "http://backend/events", "token");
      assert.deepEqual(accepted, ["chunk-0", "chunk-1", "chunk-2"]);
      assert.deepEqual(sentSequences, [0, 1, 2]);
      assert.equal(outbox.pending().length, 0);
    } finally {
      release.resolve();
      await inFlight;
      await outbox.flush();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const delivery of ["live", "replay", "batch"] as const) {
  test(`${delivery} strict completion compacts HTTP 413 with payload-bound acceptance`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const root = mkdtempSync(join(tmpdir(), "relay-strict-compact-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const outbox = new TerminalOutbox(root);
    outbox.negotiate(true, delivery === "batch");
    const event = { type: "run.completed", commandId: "cmd", leaseId: "lease", exitCode: 0,
      agentLog: "Done", generatedFiles: [{ relativePath: "report.txt", bytes: 1, contentBase64: "YQ==" }] };
    const bodies: string[] = [];
    const receipts = new Map<string, string>();
    let loseAcknowledgement = true;
    let missingProof = true;
    const send: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/reports")) return new Response("too large", { status: 413 });
      const body = String(init?.body);
      const headers = new Headers(init?.headers);
      const id = headers.get("X-Relay-Report-Id")!;
      const digest = headers.get("X-Relay-Report-Digest")!;
      assert.equal(digest, createHash("sha256").update(body).digest("hex"));
      bodies.push(body);
      const previous = receipts.get(id);
      assert.ok(!previous || previous === digest, "accepted identities must remain payload-bound");
      if (JSON.parse(body).generatedFiles[0].contentBase64) return new Response("too large", { status: 413 });
      receipts.set(id, digest);
      if (loseAcknowledgement) { loseAcknowledgement = false; throw new Error("lost acknowledgement"); }
      if (missingProof) { missingProof = false; return new Response("{}"); }
      return new Response("{}", { headers: { "X-Relay-Report-Id": id, "X-Relay-Report-Digest": digest } });
    };
    if (delivery === "live") {
      await assert.rejects(outbox.wrapFetch(send)("http://backend/events", { method: "POST", body: JSON.stringify(event) }), /lost acknowledgement/);
    } else {
      outbox.retain(event);
      await outbox.replay(send, "http://backend/events", "token");
    }
    assert.equal(outbox.status().quarantined, 0);
    const restarted = new TerminalOutbox(root);
    restarted.negotiate(true, delivery === "batch");
    await restarted.replay(send, "http://backend/events", "token");
    assert.equal(restarted.pending().length, 1, "compact success without receipt proof must retain exit evidence");
    t.mock.timers.tick(1000);
    await restarted.replay(send, "http://backend/events", "token");
    assert.equal(restarted.pending().length, 0);
    assert.ok(bodies.some(body => !JSON.parse(body).generatedFiles[0].contentBase64));
    assert.equal(JSON.parse(bodies.at(-1)!).exitCode, 0);
  });
}

for (const type of ["run.completed", "run.failed", "run.cancelled"]) {
  test(`${type} records the last captured output sequence for retention`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "relay-replay-watermark-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const outbox = new TerminalOutbox(root);
    outbox.negotiate(true, true);
    outbox.retain({ type: "run.output.batch", commandId: "cmd", leaseId: "lease", entries: [
      { sequence: 0, stream: "stdout", text: "first" }, { sequence: 1, stream: "stderr", text: "last" },
    ] });
    const terminal = outbox.retain({ type, commandId: "cmd", leaseId: "lease" });
    assert.equal(terminal.event.lastOutputSequence, 1);
    await outbox.flush();
    const restarted = new TerminalOutbox(root);
    assert.equal(restarted.pending().find(record => record.event.type === type)?.event.lastOutputSequence, 1);
  });
}

test("terminal replay watermark is isolated to its lease and includes collaboration output", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "relay-replay-lease-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outbox = new TerminalOutbox(root);
  outbox.negotiate(true);
  outbox.retain({ type: "run.output", commandId: "cmd", leaseId: "other", sequence: 999, text: "other lease" });
  outbox.retain({ type: "run.collaboration", commandId: "cmd", leaseId: "lease", sequence: 2, collaboration: {} });
  assert.equal(outbox.retain({ type: "run.cancelled", commandId: "cmd", leaseId: "lease" }).event.lastOutputSequence, 2);
  assert.equal(outbox.retain({ type: "run.failed", commandId: "empty", leaseId: "lease" }).event.lastOutputSequence, -1);
  await outbox.flush();
});

for (const delivery of ['live', 'replay', 'batch'] as const) {
  test(`${delivery} recovers a terminal identity accepted before its payload gained a watermark`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'relay-terminal-identity-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const outbox = new TerminalOutbox(root);
    outbox.negotiate(true, delivery === 'batch');
    const event = { type: 'run.cancelled', commandId: 'cmd', runId: 'run', reason: 'stopped' };
    const retained = outbox.retain(event);
    const receipts = new Map<string, string>([[retained.key, 'legacy-payload-digest']]);
    const send: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/reports')) {
        const { reports } = JSON.parse(String(init?.body));
        return Response.json({ receipts: reports.map((report: { id: string; digest: string }) => ({
          ...report, status: receipts.has(report.id) && receipts.get(report.id) !== report.digest ? 409 : 200,
        })) });
      }
      const headers = new Headers(init?.headers);
      const id = headers.get('X-Relay-Report-Id')!;
      const digest = headers.get('X-Relay-Report-Digest')!;
      if (receipts.has(id) && receipts.get(id) !== digest) {
        return Response.json({ detail: 'Report identity already accepted with a different owner or payload.' }, { status: 409 });
      }
      receipts.set(id, digest);
      return new Response('{}', { headers: { 'X-Relay-Report-Id': id, 'X-Relay-Report-Digest': digest } });
    };
    if (delivery === 'live') {
      const response = await outbox.wrapFetch(send)('http://backend/events', { method: 'POST', body: JSON.stringify(event) });
      assert.equal(response.status, 200);
    } else await outbox.replay(send, 'http://backend/events', 'token');
    assert.equal(outbox.status().pending, 0);
    assert.equal(outbox.status().quarantined, 0);
    assert.equal(receipts.get(retained.key), 'legacy-payload-digest');
    assert.equal(receipts.size, 2);
  });
}

for (const negotiated of [false, true]) {
  for (const proof of ['missing', 'wrong-id', 'wrong-digest']) {
    test(`terminal identity recovery rejects ${proof} proof across restart (negotiated=${negotiated})`, async t => {
      const root = mkdtempSync(join(tmpdir(), 'relay-terminal-identity-restart-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const outbox = new TerminalOutbox(root);
      if (negotiated) outbox.negotiate(true);
      const event = { type: 'run.cancelled', commandId: 'cmd', reason: 'stopped' };
      const legacy = outbox.retain(event).key;
      const attempts: Array<[string, string]> = [];
      let missingProof = true;
      const send: typeof fetch = async (_url, init) => {
        const headers = new Headers(init?.headers);
        const id = headers.get('X-Relay-Report-Id')!;
        const digest = headers.get('X-Relay-Report-Digest')!;
        if (id === legacy) return Response.json({ detail: 'Report identity already accepted with a different owner or payload.' }, { status: 409 });
        attempts.push([id, digest]);
        if (missingProof) {
          missingProof = false;
          return new Response('{}', { headers: proof === 'missing' ? {} : {
            'X-Relay-Report-Id': proof === 'wrong-id' ? 'wrong' : id,
            'X-Relay-Report-Digest': proof === 'wrong-digest' ? 'wrong' : digest,
          } });
        }
        return new Response('{}', { headers: { 'X-Relay-Report-Id': id, 'X-Relay-Report-Digest': digest } });
      };
      const first = await outbox.wrapFetch(send)('http://backend/events', { method: 'POST', body: JSON.stringify(event) });
      assert.equal(first.status, 503);
      assert.equal(outbox.status().pending, 1);
      const restarted = new TerminalOutbox(root);
      if (negotiated) restarted.negotiate(true);
      await restarted.replay(send, 'http://backend/events', 'token');
      assert.equal(restarted.status().pending, 0);
      assert.equal(attempts.length, 2);
      assert.deepEqual(attempts[0], attempts[1]);
    });
  }
}

for (const detail of ['Report names an unknown command.', 'Report does not match its command ownership.']) {
  test(`terminal identity recovery preserves quarantine for ${detail}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'relay-terminal-identity-refused-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const outbox = new TerminalOutbox(root);
    outbox.negotiate(true);
    let calls = 0;
    const send = outbox.wrapFetch(async () => {
      calls++;
      return Response.json({ detail }, { status: 409 });
    });
    const response = await send('http://backend/events', { method: 'POST', body: JSON.stringify({ type: 'run.cancelled', commandId: 'cmd' }) });
    assert.equal(response.status, 409);
    assert.equal(calls, 1);
    assert.equal(outbox.status().quarantined, 1);
  });
}


test('live retry does not recreate a terminal report acknowledged by replay during backoff', { timeout: 3000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-outbox-acknowledged-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outbox = new TerminalOutbox(root);
  const event = { type: 'run.completed', commandId: 'cmd', leaseId: 'lease', runId: 'run', exitCode: 0 };
  let attempts = 0;
  let retryScheduled!: () => void;
  const backoff = new Promise<void>(resolve => { retryScheduled = resolve; });
  const send: typeof fetch = async (_url, init) => {
    attempts++;
    return new Response('{}', { status: attempts === 1 ? 503 : 200, headers: new Headers(init?.headers) });
  };
  const producer = postJsonWithRetry(outbox.wrapFetch(send), 'http://backend/events', event, 'token', undefined, retryScheduled);
  await backoff;
  await outbox.replay(send, 'http://backend/events', 'token');
  assert.equal(outbox.status().pending, 0, 'replay has acknowledged the report');
  await producer;
  assert.equal(attempts, 2, 'only the failed live attempt and successful replay may reach the backend');
  assert.equal(outbox.status().pending, 0);
});

for (const batching of [false, true]) {
  test(`acknowledged reports resume receipt retirement after restart (batching=${batching})`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'relay-outbox-release-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const url = 'http://backend/events';
    const commandId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const generation = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const event = { type: 'run.cancelled', commandId, leaseId: 'lease' };
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const outbox = new TerminalOutbox(root);
    outbox.negotiate(true, batching, true);
    let journalCleared = false;
    outbox.setTerminalCleanupHandler(() => journalCleared);
    let identity = '';
    const accept: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('X-Relay-Receipt-Release'), '1');
      if (batching) {
        const { reports } = JSON.parse(String(init?.body));
        const [report] = reports;
        identity = report.id;
        return Response.json({ receipts: [{ id: identity, digest: report.digest, status: 200, releaseToken: generation }] });
      }
      identity = headers.get('X-Relay-Report-Id')!;
      return new Response(null, { headers: {
        'X-Relay-Report-Id': identity, 'X-Relay-Report-Digest': headers.get('X-Relay-Report-Digest')!,
        'X-Relay-Receipt-Token': generation,
      } });
    };
    if (batching) {
      outbox.retain(event);
      await outbox.replay(accept, url, 'token');
    } else {
      const response = await outbox.wrapFetch(accept)(url, { method: 'POST', body: JSON.stringify(event) });
      assert.equal(response.status, 200);
    }
    assert.equal(outbox.status().pending, 1);
    assert.match(readdirSync(root)[0], /\.json$/);
    journalCleared = true;
    t.mock.timers.tick(1_001);
    await outbox.replay(async (_url, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)).reports, []);
      // A reply from an older replica may acknowledge the HTTP request
      // without confirming that it retired this receipt.
      return Response.json({ receipts: [] });
    }, url, 'token');
    assert.equal(outbox.status().pending, 0);
    assert.equal(readdirSync(root).length, 1);
    assert.match(readdirSync(root)[0], /\.acked$/);

    const restarted = new TerminalOutbox(root);
    restarted.negotiate(true, batching, true);
    assert.equal(restarted.status().pending, 0);
    let releaseAttempts = 0;
    const release = (confirmed: boolean): typeof fetch => async (releaseUrl, init) => {
      releaseAttempts++;
      assert.equal(releaseUrl, 'http://backend/reports');
      assert.deepEqual(JSON.parse(String(init?.body)).releases, [{ commandId, id: identity, token: generation }]);
      return Response.json({ receipts: [], ...(confirmed && { released: true }) });
    };
    await restarted.replay(release(false), url, 'token');
    assert.equal(readdirSync(root).length, 1);
    const retry = new TerminalOutbox(root);
    retry.negotiate(true, batching, true);
    await retry.replay(release(true), url, 'token');
    assert.equal(releaseAttempts, 2);
    assert.deepEqual(readdirSync(root), []);
    assert.equal(retry.status().bytes, 0);
  });
}

for (const acceptedBeforeRestart of [false, true]) {
  test(`terminal work report survives restart and a lost response (accepted=${acceptedBeforeRestart})`, async t => {
    const root = mkdtempSync(join(tmpdir(), "relay-outbox-work-report-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const event = {
      type: "run.completed", commandId: "cmd", runId: "run", sessionId: "session", agent: "opencode", exitCode: 0,
      roundResult: { runId: "run", status: "done", work: { status: "done", evidence: ["Linked cwd check passed"] } },
    };
    const outbox = new TerminalOutbox(root);
    await outbox.capture(event);
    const accepted = new Map<string, unknown>();
    if (acceptedBeforeRestart) accepted.set(event.runId, event.roundResult);
    const recovered = new TerminalOutbox(root);
    const deliveries: unknown[] = [];
    await recovered.replay(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      deliveries.push(body);
      accepted.set(body.runId, body.roundResult);
      return new Response("{}");
    }, "http://backend/events", "token");
    await recovered.replay(async (_url, init) => { deliveries.push(JSON.parse(String(init?.body))); return new Response("{}"); }, "http://backend/events", "token");
    assert.deepEqual(deliveries, [event]);
    assert.equal(accepted.size, 1);
    assert.deepEqual(accepted.get(event.runId), event.roundResult);
    assert.equal(recovered.status().pending, 0);
  });
}

test("oversized retained UTF-8 logs use a compact receipt on the first request after restart", async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-large-log-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const event = { type: "run.completed", commandId: "cmd", exitCode: 0, agentLog: "界".repeat(1_500_000) };
  const { key } = new TerminalOutbox(root).retain(event);
  const outbox = new TerminalOutbox(root);
  outbox.negotiate(true, true);
  const requests: RequestInit[] = [];
  await outbox.replay(async (_, init) => {
    requests.push(init!);
    return new Response(null, { headers: init?.headers });
  }, "http://backend/events", "token");
  assert.equal(requests.length, 1);
  const body = String(requests[0].body);
  assert.deepEqual(JSON.parse(body), { type: "run.completed", commandId: "cmd", exitCode: 0 });
  const headers = new Headers(requests[0].headers);
  assert.notEqual(headers.get("X-Relay-Report-Id"), key);
  assert.equal(headers.get("X-Relay-Report-Digest"), createHash("sha256").update(body).digest("hex"));
  assert.equal(outbox.status().pending, 0);
});

test("an irreducible 413 defers both live and replay sends without duplicating the request", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const root = mkdtempSync(join(tmpdir(), "relay-413-retry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outbox = new TerminalOutbox(root);
  let attempts = 0;
  const reject: typeof fetch = async () => { attempts++; return new Response(null, { status: 413 }); };
  const live = outbox.wrapFetch(reject);
  const url = "http://backend/events";
  const init = { method: "POST", body: JSON.stringify({ type: "run.completed", commandId: "cmd", exitCode: 0 }) };
  assert.equal((await live(url, init)).headers.get("Retry-After"), "60");
  t.mock.timers.tick(30_000);
  await outbox.replay(reject, url, "token");
  assert.equal((await live(url, init)).status, 503);
  assert.equal(attempts, 1);
  assert.equal(outbox.status().pending, 1);
  t.mock.timers.tick(30_000);
  await outbox.replay(async () => new Response(null), url, "token");
  assert.equal(outbox.status().pending, 0);
});

test("a retained checkout is filtered before upload without losing the deliverable", async t => {
  const root = mkdtempSync(join(tmpdir(), "relay-checkout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const report = { relativePath: "report.md", bytes: 1, contentBase64: "YQ==" };
  const files = Array.from({ length: 30_000 }, (_, i) => ({
    relativePath: `checkout/src/module-${i}.py`, title: `module-${i}.py`, bytes: 300,
    contentType: "application/octet-stream", snapshotSkipped: "not-snapshotable-type",
  }));
  const event = { type: "run.completed", commandId: "cmd", exitCode: 0, generatedFiles: [...files, report] };
  assert.ok(Buffer.byteLength(JSON.stringify(event)) > 4 * 1024 * 1024);
  const outbox = new TerminalOutbox(root);
  const stored = outbox.retain(event);
  // Simulate the original payload persisted before deliverable filtering.
  writeFileSync(join(root, stored.key + ".json"), JSON.stringify(event));
  const pending = new TerminalOutbox(root);
  const sent: string[] = [];
  await pending.replay(async (_, init) => {
    sent.push(String(init?.body));
    return new Response(null);
  }, "http://backend/events", "token");
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0]).generatedFiles, [report]);
  assert.equal(pending.status().pending, 0);
});

test("repeated compact refusals pause across restart without removing the original", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const root = mkdtempSync(join(tmpdir(), "relay-repeated-refusal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outbox = new TerminalOutbox(root);
  let attempts = 0;
  const reject: typeof fetch = async () => { attempts++; return new Response(null, { status: 413 }); };
  const url = "http://backend/events";
  outbox.retain({ type: "run.completed", commandId: "cmd", exitCode: 0 });
  for (let i = 0; i < 3; i++) {
    await outbox.replay(reject, url, "token");
    t.mock.timers.tick(61_000);
  }
  const restarted = new TerminalOutbox(root);
  await restarted.replay(reject, url, "token");
  assert.equal(attempts, 3);
  assert.equal(restarted.status().quarantined, 1);
  assert.equal(restarted.pending().length, 1);
});

test('receipt cleanup rides the next report and flushes after a bounded idle interval', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-release-coalesce-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const outbox = new TerminalOutbox(root);
  outbox.negotiate(true, true, true);
  const batches: number[][] = [];
  const send: typeof fetch = async (_url, init) => {
    const { reports, releases = [] } = JSON.parse(String(init?.body));
    batches.push([reports.length, releases.length]);
    return Response.json({ released: true, receipts: reports.map(({ id, digest }: { id: string; digest: string }) =>
      ({ id, digest, status: 200, releaseToken: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })) });
  };
  const replay = () => outbox.replay(send, 'http://backend/events', 'token');
  for (const digit of ['1', '2', '3']) {
    outbox.retain({ type: 'run.cancelled', commandId: digit + 'aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', leaseId: 'lease' });
    await replay();
    t.mock.timers.tick(7_000);
    await replay();
  }
  assert.deepEqual(batches, [[1, 0], [1, 1], [1, 1]]);
  t.mock.timers.tick(7_999);
  await replay();
  assert.deepEqual(batches, [[1, 0], [1, 1], [1, 1]]);
  t.mock.timers.tick(1);
  await replay();
  assert.deepEqual(batches, [[1, 0], [1, 1], [1, 1], [0, 1]]);
  assert.deepEqual(readdirSync(root), []);
});
