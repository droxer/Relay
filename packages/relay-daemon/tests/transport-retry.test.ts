import assert from 'node:assert/strict';
import { test } from 'node:test';
import { delay, postJson } from '../src/backend-transport.js';
import { responseErrorDetail } from '../src/http-error-detail.js';
import { retryAfterMs } from '../src/transport-retry.js';

test('Retry-After accepts seconds and HTTP dates without negative or nonfinite delays', () => {
  assert.equal(retryAfterMs('3', 0), 3000);
  assert.equal(retryAfterMs('Thu, 01 Jan 1970 00:00:05 GMT', 1000), 4000);
  assert.equal(retryAfterMs('Thu, 01 Jan 1970 00:00:00 GMT', 1000), 0);
  for (const value of [null, '', 'no', '-1', 'Infinity']) assert.equal(retryAfterMs(value, 0), 0);
});

test('a delay beyond the Node timer limit keeps its full deadline', async t => {
  const timerLimit = 2 ** 31 - 1;
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = t.mock.method(globalThis, 'setTimeout');
  const stop = new AbortController();
  let finished = false;
  const pending = delay(timerLimit + 100, stop.signal).then(() => { finished = true; });
  try {
    assert.equal(schedule.mock.calls[0]?.arguments[1], timerLimit);
    now += timerLimit;
    t.mock.timers.tick(timerLimit);
    await Promise.resolve();
    assert.equal(finished, false);
    assert.equal(schedule.mock.calls[1]?.arguments[1], 100);
    now += 100;
    t.mock.timers.tick(100);
    await pending;
    assert.equal(finished, true);
  } finally {
    stop.abort();
    await pending.catch(() => undefined);
  }
});

test('error details stop reading at a bounded prefix and release the body', async () => {
  let reads = 0;
  let cancelled = false;
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (++reads === 1) controller.enqueue(Buffer.from('<html><title>Gateway unavailable</title>' + ' '.repeat(64 * 1024)));
      else controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }), { status: 502 });
  assert.equal(await responseErrorDetail(response), 'HTML error page: Gateway unavailable');
  assert.equal(reads, 1);
  assert.equal(cancelled, true);
});

test('a status-only post consumes its acknowledgement body', async () => {
  const response = new Response('{"ok":true}', { status: 202 });
  await postJson(async () => response, 'http://relay.test/events', {});
  assert.equal(response.bodyUsed, true);
});
