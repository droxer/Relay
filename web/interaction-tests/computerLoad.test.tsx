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

it("waits, renders, hides expired readings, recovers and isolates account changes", async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: cn } } });
  const t = i18n.getFixedT("zh-CN");
  vi.useFakeTimers();
  const sample = { cpuPercent: 91, usedBytes: 2 ** 30, totalBytes: 2 ** 31, ageMs: 0 };
  const reply = () => Response.json({ loads: { pc: sample } });
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ loads: {} }))
    .mockResolvedValueOnce(reply()).mockRejectedValueOnce(Error()).mockResolvedValueOnce(reply())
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
  expect(fetch.mock.calls[0][1].cache).toBe("no-store");
  await advance(5000);
  expect(screen.getByText("91%")).toBeTruthy();
  expect(screen.getByText("50%")).toBeTruthy();
  expect(screen.getByText("已用 1 / 2 GB")).toBeTruthy();
  await advance(5000);
  expect(screen.queryByText("91%")).toBeNull();
  expect(screen.getByText("实时负载暂不可用")).toBeTruthy();
  await advance(5000);
  expect(screen.getByText("91%")).toBeTruthy();
  await advance(15000);
  expect(screen.queryByText("91%")).toBeNull();
  view.rerender(<Page owner="other" />);
  expect(screen.getByText("正在获取…")).toBeTruthy();
  view.rerender(<Page version="0.1.72" />);
  expect(screen.getByText("升级客户端以查看实时负载")).toBeTruthy();
  view.rerender(<Page online={false} />);
  expect(screen.getByText("实时负载暂不可用")).toBeTruthy();
  expect(screen.queryByText("0%")).toBeNull();
});
