import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { RelayEntry } from "../src/components/RelayEntry";

const getMe = vi.hoisted(() => vi.fn());
vi.mock("../src/i18n", () => ({ default: { language: "en", changeLanguage: vi.fn(async () => undefined) } }));
vi.mock("../src/api", () => ({ getMe, RelayApiError: class extends Error {} }));
// A chunk that fails to load, as after a deploy removed it.
vi.mock("../src/App", () => {
  throw new Error("chunk failed to load");
});
vi.mock("../src/components/AuthScreens", () => {
  throw new Error("sign-in chunk failed to load");
});
vi.mock("../src/components/landing/LandingScreen", () => {
  throw new Error("landing chunk failed to load");
});

class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    return this.state.error ? <p>boundary: {this.state.error.message}</p> : this.props.children;
  }
}

afterEach(() => {
  getMe.mockReset();
  window.history.replaceState(null, "", "/");
});

for (const { screenName, path, session } of [
  { screenName: "app", path: "/threads", session: { authenticated: true, user: { id: "account", username: "ada", role: "user" } } },
  { screenName: "sign-in", path: "/login", session: { authenticated: false } },
  { screenName: "landing", path: "/", session: { authenticated: false } },
]) {
  it(`reports a failed ${screenName} chunk to the error boundary`, async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    getMe.mockResolvedValue(session);
    window.history.replaceState(null, "", path);
    render(
      <Boundary>
        <QueryClientProvider client={new QueryClient()}>
          <RelayEntry />
        </QueryClientProvider>
      </Boundary>,
    );
    expect(await screen.findByText(/^boundary:/)).toBeTruthy();
    expect(screen.queryByText("login.checking")).toBeNull();
  });
}
