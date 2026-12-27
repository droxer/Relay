import { act, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { afterEach, expect, it, vi } from "vitest";
import cn from "../src/i18n/locales/zh-CN/translation.json";
import { ComputerLoadSection } from "../src/components/computer/ComputerLoad";
import { useComputerLoads } from "../src/hooks/useComputerLoads";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("waits, renders, tracks sparkline history, hides expired readings, recovers and isolates account changes", async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: cn } } });
  const t = i18n.getFixedT("zh-CN");
  vi.useFakeTimers();
  const sample1 = { cpuPercent: 91, usedBytes: 2 ** 30, totalBytes: 2 ** 31, ageMs: 0 };
  const sample2 = { cpuPercent: 78, usedBytes: 2 ** 30, totalBytes: 2 ** 31, ageMs: 0 };
  const sample3 = { cpuPercent: 42, usedBytes: 2 ** 30, totalBytes: 2 ** 31, ageMs: 0 };
  const reply = (sample = sample1) => Response.json({ loads: { pc: sample } });
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ loads: {} }))
    .mockResolvedValueOnce(reply(sample1))
    .mockResolvedValueOnce(reply(sample2))
    .mockRejectedValueOnce(Error())
    .mockResolvedValueOnce(reply(sample3))
    .mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal("fetch", fetch);
  function Page({ owner = "me", online = true, version = "0.1.73" }) {
    const loads = useComputerLoads(owner, online ? ["pc"] : []);
    return <ComputerLoadSection load={loads?.get("pc")} online={online} version={version} t={t} />;
  }
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const view = render(<Page />);
  await advance(0);
  expect(screen.getByText("正在获取…")).toBeTruthy();
  expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");
  expect(fetch.mock.calls[0][1].cache).toBe("no-store");
  await advance(5000);
  expect(screen.getByText("91%")).toBeTruthy();
  expect(screen.getByText("50%")).toBeTruthy();
  expect(screen.getByText("已用 1 / 2 GB")).toBeTruthy();
  expect(screen.getByText("剩余 1 GB")).toBeTruthy();
  expect(screen.getByRole("meter", { name: "CPU" }).getAttribute("aria-valuenow")).toBe("91");
  expect(screen.getByRole("meter", { name: "CPU" }).querySelector("[data-tone]")?.getAttribute("data-tone")).toBe("err");
  expect(screen.queryByText(/峰值/)).toBeNull();
  await advance(5000);
  expect(screen.getByText("78%")).toBeTruthy();
  expect(screen.getByText("峰值 91%")).toBeTruthy();
  expect(screen.getByRole("meter", { name: "CPU" }).querySelector("[data-tone]")?.getAttribute("data-tone")).toBe("warn");
  await advance(5000);
  expect(screen.queryByText("78%")).toBeNull();
  expect(screen.getByText("实时负载暂不可用")).toBeTruthy();
  await advance(5000);
  expect(screen.getByText("42%")).toBeTruthy();
  // Failure cleared previous sparkline history, so peak does not linger from before the gap.
  expect(screen.queryByText(/峰值/)).toBeNull();
  expect(screen.getByRole("meter", { name: "CPU" }).querySelector("[data-tone]")?.getAttribute("data-tone")).toBe("normal");
  await advance(15000);
  expect(screen.queryByText("42%")).toBeNull();
  view.rerender(<Page owner="other" />);
  expect(screen.getByText("正在获取…")).toBeTruthy();
  view.rerender(<Page version="0.1.72" />);
  expect(screen.getByText("升级客户端以查看实时负载")).toBeTruthy();
  view.rerender(<Page online={false} />);
  expect(screen.getByText("实时负载暂不可用")).toBeTruthy();
  expect(screen.getByText("已离线")).toBeTruthy();
  expect(screen.queryByText("0%")).toBeNull();
});

it("uses pressure for memory warnings and retains the threshold for older Computers", async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: cn } } });
  const card = (usedBytes: number, memoryPressure?: boolean) => <ComputerLoadSection
    online t={i18n.getFixedT("zh-CN")} load={{ updated: Date.now(),
      sample: { cpuPercent: 32, usedBytes, totalBytes: 100, ageMs: 0, memoryPressure } }} />;
  const view = render(card(92, false));
  function expectTone(tone: string) {
    const meters = screen.getAllByRole("meter");
    expect(meters[0]?.querySelector("[data-tone]")?.getAttribute("data-tone")).toBe("normal");
    expect(meters[1]?.querySelector("[data-tone]")?.getAttribute("data-tone")).toBe(tone);
    expect(view.container.querySelector(".computer-load-pip")?.getAttribute("data-tone")).toBe(tone);
  }
  expectTone("normal");
  view.rerender(card(65, true));
  expectTone("warn");
  view.rerender(card(92));
  expectTone("err");
});
