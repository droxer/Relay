import assert from "node:assert/strict";
import { it } from "node:test";
import { createLoadSampler, reportComputerLoad } from "../src/computer-load.js";

const core = (user: number, idle: number) => ({ model: "", speed: 1, times: { user, idle, nice: 0, sys: 0, irq: 0 } });

it("uses elapsed ticks across all CPUs and discards unavailable or discontinuous intervals", () => {
  const read = createLoadSampler();
  assert.equal(read([], 100, 50, 1), undefined);
  assert.equal(read([core(1, 1), core(2, 1)], 100, 50, 2), undefined);
  assert.deepEqual(read([core(2, 4), core(2, 7)], 100, 30, 3), { cpuPercent: 10, usedBytes: 70, totalBytes: 100 });
  assert.equal(read([core(2, 4), core(2, 7)], 100, 50, 4), undefined);
  assert.equal(read([core(1, 5), core(3, 8)], 100, 50, 5), undefined);
  assert.equal(read([core(2, 6), core(4, 9)], 100, 101, 6), undefined);
  assert.equal(read([core(3, 7), core(5, 10)], 100, 50, 20000), undefined);
});

it("drops failures without replay and resumes with a fresh sample", async () => {
  const stop = new AbortController();
  const seen: number[] = [];
  let count = 0;
  await reportComputerLoad(stop.signal, () => true, async load => {
    seen.push(load.cpuPercent);
    if (seen.length === 1) throw Error();
    stop.abort();
  }, () => {
    if (++count === 1) throw Error();
    return { cpuPercent: count, usedBytes: 1, totalBytes: 2 };
  }, 1);
  assert.deepEqual(seen, [2, 3]);
});

it("samples every interval but skips only one idle send before checking for viewers again", async () => {
  const stop = new AbortController();
  const seen: number[] = [];
  let tick = 0;
  await reportComputerLoad(stop.signal, () => true, async load => {
    seen.push(load.cpuPercent);
    if (tick === 5) stop.abort();
    return tick === 1 ? 'idle' : undefined;
  }, () => ({ cpuPercent: ++tick, usedBytes: 1, totalBytes: 2 }), 1);
  assert.deepEqual(seen, [1, 3, 4, 5]);
});
