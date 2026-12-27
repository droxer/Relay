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
  const body = JSON.stringify({ text: "a".repeat(32 * 1024) });
  await upload("/reports", { method: "POST", body });
  enabled = true;
  await upload("/reports", { method: "POST", body });
  await upload("/events", { method: "POST", body: "{}" });
  assert.deepEqual(encodings, ["identity", "gzip", "identity"]);
});
