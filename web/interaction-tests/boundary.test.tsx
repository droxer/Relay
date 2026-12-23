import { fireEvent, render, screen } from "@testing-library/react";
import { it, expect, vi } from "vitest";
it("keeps navigation available when a screen throws and resets for a new route", async () => {
  const { ScreenErrorBoundary } = await import("../src/components/ScreenErrorBoundary");
  vi.spyOn(console, "error").mockImplementation(() => {});
  function Broken(): never { throw new Error("chunk failed"); }
  const view = render(<><nav>Navigation</nav><ScreenErrorBoundary resetKey="a"><Broken /></ScreenErrorBoundary></>);
  expect(screen.getByText("Navigation")).toBeTruthy();
  expect(screen.getByRole("alert")).toBeTruthy();
  view.rerender(<><nav>Navigation</nav><ScreenErrorBoundary resetKey="b"><p>Working screen</p></ScreenErrorBoundary></>);
  expect(screen.getByText("Working screen")).toBeTruthy();
});

it("reports the failure with its component stack instead of swallowing it", async () => {
  const { ScreenErrorBoundary } = await import("../src/components/ScreenErrorBoundary");
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  function Broken(): never { throw new Error("render exploded"); }
  render(<ScreenErrorBoundary resetKey="a"><Broken /></ScreenErrorBoundary>);
  expect(report).toHaveBeenCalledWith(
    "[relay] screen failed to render",
    expect.objectContaining({ message: "render exploded" }),
    expect.objectContaining({ componentStack: expect.any(String) }),
  );
});

it("retries the same screen in place before falling back to a full reload", async () => {
  const { ScreenErrorBoundary } = await import("../src/components/ScreenErrorBoundary");
  vi.spyOn(console, "error").mockImplementation(() => {});
  let shouldThrow = true;
  function Flaky() {
    if (shouldThrow) throw new Error("transient");
    return <p>Recovered screen</p>;
  }
  render(<ScreenErrorBoundary resetKey="a"><Flaky /></ScreenErrorBoundary>);
  expect(screen.getByRole("alert")).toBeTruthy();

  shouldThrow = false;
  fireEvent.click(screen.getByRole("button", { name: "errors.try_again" }));

  expect(screen.getByText("Recovered screen")).toBeTruthy();
});

it("reloads once onto the new build when a deploy removed the screen's chunk", async () => {
  const { ScreenErrorBoundary } = await import("../src/components/ScreenErrorBoundary");
  const chunkReload = await import("../src/lib/chunkReload");
  const { CHUNK_RELOAD_KEY, reloadForChunkError } = chunkReload;
  // jsdom cannot navigate. Keep the real storage and cooldown logic.
  const reload = vi.fn();
  const guard = vi.spyOn(chunkReload, "reloadForChunkError").mockImplementation(error =>
    reloadForChunkError(error, { storage: window.sessionStorage, now: Date.now(), reload }),
  );
  window.sessionStorage.removeItem(CHUNK_RELOAD_KEY);
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  function MissingChunk(): never {
    const error = new Error("Failed to load chunk /_next/static/chunks/gone.js from module 9");
    error.name = "ChunkLoadError";
    throw error;
  }
  try {
    const view = render(<ScreenErrorBoundary resetKey="a"><MissingChunk /></ScreenErrorBoundary>);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_KEY)).toMatch(/^\d+$/);
    expect(report).not.toHaveBeenCalledWith("[relay] screen failed to render", expect.anything(), expect.anything());

    view.unmount();
    render(<ScreenErrorBoundary resetKey="a"><MissingChunk /></ScreenErrorBoundary>);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toBeTruthy();
  } finally {
    guard.mockRestore();
    window.sessionStorage.removeItem(CHUNK_RELOAD_KEY);
  }
});
