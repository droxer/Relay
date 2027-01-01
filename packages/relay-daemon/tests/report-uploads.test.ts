import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serializeReportUploads } from '../src/report-uploads.ts';

test('live events and replay batches share a single upload slot per daemon', async () => {
  const first = Promise.withResolvers<Response>();
  const sent: string[] = [];
  const upload = serializeReportUploads(async url => {
    sent.push(String(url));
    return sent.length === 1 ? first.promise : new Response();
  });
  const live = upload('/events');
  const replay = upload('/reports');
  const next = upload('/events');
  await Promise.resolve();
  assert.deepEqual(sent, ['/events']);
  first.reject(new Error('connection lost'));
  await assert.rejects(live, /connection lost/);
  await Promise.all([replay, next]);
  assert.deepEqual(sent, ['/events', '/reports', '/events']);
});

test('a waiting upload can time out without sending or releasing another upload', async () => {
  const first = Promise.withResolvers<Response>();
  const sent: string[] = [];
  const upload = serializeReportUploads(async url => {
    sent.push(String(url));
    return sent.length === 1 ? first.promise : new Response();
  });
  const live = upload('/events');
  const controller = new AbortController();
  const expired = upload('/expired', { signal: controller.signal });
  const next = upload('/reports');
  controller.abort();
  await assert.rejects(expired, { name: 'AbortError' });
  assert.deepEqual(sent, ['/events']);
  first.resolve(new Response());
  await Promise.all([live, next]);
  assert.deepEqual(sent, ['/events', '/reports']);
});

test('negotiated report compression preserves the exact JSON and falls back during a rolling upgrade', async () => {
  const { gunzipSync } = await import("node:zlib");
  const body = JSON.stringify({ text: "日本語".repeat(30000) });
  let attempts = 0;
  const upload = serializeReportUploads(async (_, init) => {
    if (++attempts === 1) {
      assert.equal(new Headers(init?.headers).get("content-encoding"), "gzip");
      const bytes = init?.body as Uint8Array;
      assert.ok(bytes.length < 4096);
      assert.equal(gunzipSync(bytes).toString(), body);
      return new Response(null, { status: 415 });
    }
    assert.equal(init?.body, body);
    return new Response();
  }, () => true);
  assert.equal((await upload("/reports", { method: "POST", body })).status, 200);
  assert.equal(attempts, 2);
});

test("only a legacy JSON decoding error warrants resending a compressed 400", async () => {
  for (const detail of ["Invalid JSON request body.", "Invalid receipt release."]) {
    const bodies: string[] = [];
    const upload = serializeReportUploads(async (_, init) => {
      bodies.push(new Headers(init?.headers).get("content-encoding") ?? "identity");
      return Response.json({ detail }, { status: 400 });
    }, () => true);
    const response = await upload("/reports", { method: "POST", body: "x".repeat(70_000) });
    assert.deepEqual(await response.json(), { detail });
    assert.deepEqual(bodies, detail.startsWith("Invalid JSON") ? ["gzip", "identity"] : ["gzip"]);
  }
});

test("compress medium report batches only after negotiation and leave small events alone", async () => {
  let enabled = false;
  const encodings: string[] = [];
  const upload = serializeReportUploads(async (_, init) => {
    encodings.push(new Headers(init?.headers).get("content-encoding") ?? "identity");
    return new Response();
  }, () => enabled);
  const body = JSON.stringify({ text: "a".repeat(2 * 1024) });
  await upload("/reports", { method: "POST", body });
  enabled = true;
  await upload("/reports", { method: "POST", body });
  await upload("/events", { method: "POST", body: "{}" });
  assert.deepEqual(encodings, ["identity", "gzip", "identity"]);
});

test("only accepted, identical preview bytes are replaced in a durable terminal report", async () => {
  const content = "abcd".repeat(64 * 1024);
  const preview = { type: "run.files", commandId: "c", leaseId: "l", runId: "r", sessionId: "s",
    generatedFiles: [{ contentBase64: content }] };
  const terminal = { ...preview, type: "run.completed", agentLog: "finished ✅" };
  const headers = { "X-Relay-Report-Digest": "a".repeat(64) };
  for (const status of [200, 400, 412, 415]) {
    const sent: string[] = [];
    const upload = serializeReportUploads(async (_, init) => {
      const mode = new Headers(init?.headers).get("X-Relay-Preview");
      if (mode === "offer") return new Response(null, { headers: { "X-Relay-Preview": "accepted" } });
      sent.push(String(init?.body));
      if (mode === "references" && status === 400) {
        return Response.json({ detail: "Invalid durable report identity or digest." }, { status });
      }
      return new Response(null, { status: mode === "references" ? status : 200 });
    });
    await upload("/events", { body: JSON.stringify(preview) });
    const body = JSON.stringify(terminal);
    assert.ok((await upload("/events", { headers, body })).ok);
    assert.ok(sent[0].length < 350);
    assert.match(JSON.parse(sent[0]).generatedFiles[0].contentBase64, /^@[0-9a-f]{64}$/);
    assert.deepEqual(sent.slice(1), status === 200 ? [] : [body]);
    await upload("/events", { headers, body });
    assert.equal(sent.at(-1), body);
  }
});

test("changed files, other leases and unconfirmed previews retain full content", async () => {
  const preview = { type: "run.files", commandId: "c", leaseId: "l", runId: "r", sessionId: "s",
    generatedFiles: [{ contentBase64: "A".repeat(8192) }] };
  for (const variant of ["changed", "lease", "legacy"]) {
    const upload = serializeReportUploads(async (_, init) => {
      assert.ok(String(init?.body).length > 8192);
      return new Response(null, { headers: variant === "legacy" ? {} : { "X-Relay-Preview": "accepted" } });
    });
    await upload("/events", { body: JSON.stringify(preview) });
    await upload("/events", { headers: { "X-Relay-Report-Digest": "a".repeat(64) },
      body: JSON.stringify({ ...preview, type: "run.completed", leaseId: variant === "lease" ? "other" : "l",
        generatedFiles: variant === "changed" ? [{ contentBase64: "B".repeat(8192) }] : preview.generatedFiles }) });
  }
});
