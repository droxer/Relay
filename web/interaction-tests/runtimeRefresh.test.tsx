import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { RuntimeRefreshButton } from "../src/components/computer/RuntimeRefreshButton";
import { requestRuntimeRefresh, getRuntimeRefresh } from "../src/api";
vi.mock("../src/api", () => ({ requestRuntimeRefresh: vi.fn(), getRuntimeRefresh: vi.fn() }));
beforeEach(() => vi.clearAllMocks());
it("waits for daemon acknowledgement before reporting a completed refresh", async () => {
  vi.mocked(requestRuntimeRefresh).mockResolvedValue({ commandId: "refresh-1" });
  vi.mocked(getRuntimeRefresh).mockResolvedValue({ status: "completed" });
  render(<RuntimeRefreshButton nodeId="node-1" online supported busy={false} />);
  fireEvent.click(screen.getByRole("button", { name: "computer.refresh_runtimes" }));
  await waitFor(() => expect(requestRuntimeRefresh).toHaveBeenCalledWith("node-1"));
  expect(await screen.findByText("computer.refresh_completed")).toBeTruthy();
});
it("disables unsupported and offline computers", () => {
  const view = render(<RuntimeRefreshButton nodeId="node-1" online={false} supported busy={false} />);
  expect(screen.getByRole("button").hasAttribute("disabled")).toBe(true);
  view.rerender(<RuntimeRefreshButton nodeId="node-1" online supported={false} busy={false} />);
  expect(screen.getByRole("button").hasAttribute("disabled")).toBe(true);
});

it("uses the latest callback without restarting a pending or completed refresh", async () => {
  const pending = Promise.withResolvers<{ status: "completed" }>();
  vi.mocked(requestRuntimeRefresh).mockResolvedValue({ commandId: "refresh-2" });
  vi.mocked(getRuntimeRefresh).mockReturnValue(pending.promise);
  const first = vi.fn();
  const latest = vi.fn();
  const button = (onRefreshed: () => void) => (
    <RuntimeRefreshButton nodeId="node-1" online supported busy={false} onRefreshed={onRefreshed} />
  );
  const view = render(button(first));
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(getRuntimeRefresh).toHaveBeenCalledTimes(1));
  view.rerender(button(latest));
  pending.resolve({ status: "completed" });
  await screen.findByText("computer.refresh_completed");
  view.rerender(button(first));
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledTimes(1);
  expect(getRuntimeRefresh).toHaveBeenCalledTimes(1);
});
