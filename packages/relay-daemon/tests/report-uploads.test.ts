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
