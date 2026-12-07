import userEvent from "@testing-library/user-event";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { DashboardView } from "../src/components/admin/dashboard/DashboardView";
import { getDashboardSessions, getDashboardTokens } from "../src/api";
import type { NodeMetrics } from "../src/hooks/useNodeMetrics";

vi.mock("../src/api", () => ({
  getDashboardAgents: vi.fn(async () => ({ count: 0 })),
  getDashboardSessions: vi.fn(async () => ({ total: 0, last24h: 0, last7d: 0, statusCounts: {}, dailyCounts: [], topUsers: [] })),
  getDashboardTokens: vi.fn(async () => ({ available: false, daily: [] })),
}));

function show() {
  vi.mocked(getDashboardSessions).mockClear();
  vi.mocked(getDashboardTokens).mockClear();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}>
    <DashboardView nodes={[]} metrics={{ total: 0, queued: 0 } as NodeMetrics} onManageNodes={() => {}} />
  </QueryClientProvider>);
  return { client, view };
}

async function selectRange(value: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("combobox", { name: "admin.v2.dash_range" }));
  await user.click(await screen.findByRole("option", { name: `admin.v2.dash_range_${value}` }));
}

it("reads each historical aggregate once per server cache window", async () => {
  vi.useFakeTimers();
  focusManager.setFocused(true);
  const { client, view } = show();
  try {
    await act(() => vi.advanceTimersByTimeAsync(29_999));
    expect(getDashboardSessions).toHaveBeenCalledTimes(1);
    expect(getDashboardTokens).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(30_001));
    expect(getDashboardSessions).toHaveBeenCalledTimes(3);
    expect(getDashboardTokens).toHaveBeenCalledTimes(3);
  } finally {
    view.unmount();
    client.clear();
    focusManager.setFocused(undefined);
    vi.useRealTimers();
  }
});

it("defaults to seven days and changes both historical queries together", async () => {
  show();
  expect(screen.getByRole("combobox", { name: "admin.v2.dash_range" }).textContent).toContain("admin.v2.dash_range_7d");
  await waitFor(() => expect(getDashboardSessions).toHaveBeenCalledTimes(1));
  const initial = vi.mocked(getDashboardSessions).mock.calls[0][1]!;
  expect((Date.parse(initial.end) - Date.parse(initial.start)) / 86400000).toBe(6);
  await selectRange("30d");
  await waitFor(() => expect(getDashboardSessions).toHaveBeenCalledTimes(2));
  const range = vi.mocked(getDashboardSessions).mock.calls[1][1]!;
  expect((Date.parse(range.end) - Date.parse(range.start)) / 86400000).toBe(29);
  expect(vi.mocked(getDashboardTokens).mock.calls.at(-1)?.[2]).toEqual(range);
});

it("filters both historical queries to today in the viewer's local calendar", async () => {
  show();
  await selectRange("today");
  await waitFor(() => expect(getDashboardSessions).toHaveBeenCalledTimes(2));
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const range = { start: today, end: today };
  expect(vi.mocked(getDashboardSessions).mock.calls.at(-1)?.[1]).toEqual(range);
  expect(vi.mocked(getDashboardTokens).mock.calls.at(-1)?.[2]).toEqual(range);
});

it("uses the previous calendar month and only applies a valid custom range on submit", async () => {
  show();
  await selectRange("month");
  await waitFor(() => expect(getDashboardSessions).toHaveBeenCalledTimes(2));
  const month = vi.mocked(getDashboardSessions).mock.calls[1][1]!;
  expect(month.start.endsWith("-01")).toBe(true);
  expect(new Date(`${month.end}T12:00:00`).getMonth()).toBe((new Date().getMonth() + 11) % 12);
  await selectRange("custom");
  fireEvent.change(screen.getByLabelText("admin.v2.dash_range_start"), { target: { value: "2026-01-10" } });
  fireEvent.change(screen.getByLabelText("admin.v2.dash_range_end"), { target: { value: "2026-01-09" } });
  expect((screen.getByRole("button", { name: "admin.v2.dash_range_apply" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("admin.v2.dash_range_end"), { target: { value: "2026-01-11" } });
  expect(getDashboardSessions).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "admin.v2.dash_range_apply" }));
  await waitFor(() => expect(getDashboardSessions).toHaveBeenCalledTimes(3));
  expect(vi.mocked(getDashboardSessions).mock.calls[2][1]).toEqual({ start: "2026-01-10", end: "2026-01-11" });
  expect(vi.mocked(getDashboardTokens).mock.calls.at(-1)?.[2]).toEqual({ start: "2026-01-10", end: "2026-01-11" });
});

it("handles month boundaries, leap years, and custom range limits", async () => {
  const { dashboardPresetRange, validDashboardRange } = await import("../src/lib/dashboardRange");
  expect(dashboardPresetRange("today", new Date(2026, 0, 1, 0, 1))).toEqual({ start: "2026-01-01", end: "2026-01-01" });
  expect(dashboardPresetRange("today", new Date(2024, 1, 29, 23, 59))).toEqual({ start: "2024-02-29", end: "2024-02-29" });
  expect(dashboardPresetRange("month", new Date(2026, 0, 15))).toEqual({ start: "2025-12-01", end: "2025-12-31" });
  expect(dashboardPresetRange("month", new Date(2024, 2, 15))).toEqual({ start: "2024-02-01", end: "2024-02-29" });
  expect(dashboardPresetRange("7d", new Date(2026, 0, 3))).toEqual({ start: "2025-12-28", end: "2026-01-03" });
  expect(validDashboardRange({ start: "2026-01-01", end: "2026-01-01" })).toBe(true);
  expect(validDashboardRange({ start: "2026-01-01", end: "2027-01-01" })).toBe(true);
  expect(validDashboardRange({ start: "2026-01-01", end: "2027-01-02" })).toBe(false);
  expect(validDashboardRange({ start: "", end: "2026-01-01" })).toBe(false);
});


it("keeps loading token usage unavailable instead of showing zero or an empty result", async () => {
  vi.mocked(getDashboardTokens).mockImplementationOnce(() => new Promise(() => {}));
  show();
  const tile = screen.getByText("admin.v2.dash_kpi_tokens").closest(".adm-dash-tile")!;
  expect(tile.querySelector(".adm-kpi-skeleton")).toBeTruthy();
  expect(tile.textContent).toContain("admin.v2.dash_loading");
  expect(screen.queryByText("admin.v2.dash_tokens_empty")).toBeNull();
  await waitFor(() => expect(getDashboardTokens).toHaveBeenCalledTimes(1));
});

it("describes chart results using the selected range in both languages", async () => {
  const en = (await import("../src/i18n/locales/en/translation.json")).default.admin.v2;
  const zh = (await import("../src/i18n/locales/zh-CN/translation.json")).default.admin.v2;
  expect(en.dash_range_today).toBe("Today");
  expect(zh.dash_range_today).toBe("今天");
  expect(en.dash_sessions_title).toBe("Activity");
  expect(en.dash_sessions_empty).toBe("No activity in the selected range.");
  expect(zh.dash_sessions_title).toBe("活动");
  expect(zh.dash_sessions_empty).toBe("所选时间范围内没有活动。");
});

it("offers all time and requests complete history for both historical queries", async () => {
  show();
  await selectRange("all");
  await waitFor(() => expect(getDashboardSessions).toHaveBeenCalledTimes(2));
  expect(vi.mocked(getDashboardSessions).mock.calls.at(-1)?.[1]).toBe("all");
  expect(vi.mocked(getDashboardTokens).mock.calls.at(-1)?.[2]).toBe("all");
});


it("returns from all time to editable custom dates without applying a stale preset", async () => {
  show();
  await selectRange("all");
  await selectRange("custom");
  expect((screen.getByLabelText("admin.v2.dash_range_start") as HTMLInputElement).value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(screen.getByRole("button", { name: "admin.v2.dash_range_apply" })).toBeTruthy();
});
