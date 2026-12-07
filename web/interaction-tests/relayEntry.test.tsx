import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RelayEntry } from "../src/components/RelayEntry";
import { APP_NAVIGATION_EVENT } from "../src/lib/appRoute";
import { SIGNED_IN_HINT_KEY } from "../src/lib/appStorage";
import type { CurrentUser } from "../src/types";

const { getMe, ApiError } = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  }
  return { getMe: vi.fn(), ApiError };
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", t: (key: string) => key, changeLanguage: vi.fn(async () => undefined) },
  }),
}));
vi.mock("../src/i18n", () => ({ default: { language: "en", changeLanguage: vi.fn(async () => undefined) } }));
vi.mock("../src/api", () => ({ getMe, RelayApiError: ApiError }));
vi.mock("../src/App", () => ({
  App: ({ onInitialScreenReady }: { onInitialScreenReady?: () => void }) => {
    useLayoutEffect(() => { onInitialScreenReady?.(); }, [onInitialScreenReady]);
    return <p>relay app</p>;
  },
}));
vi.mock("../src/components/AuthScreens", () => ({ AuthScreens: () => <p>sign-in screen</p> }));
vi.mock("../src/lib/routeChunks", () => ({ preloadRouteChunks: vi.fn() }));
vi.mock("../src/components/landing/LandingScreen", () => ({ LandingScreen: () => <p>landing page</p> }));

const user = { id: "account-1", userId: "u-1", username: "ada", role: "user" } satisfies CurrentUser;

function renderEntry() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><RelayEntry /></QueryClientProvider>);
  return client;
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  getMe.mockReset();
  getMe.mockRejectedValue(new ApiError("signed out", 401));
});

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

it("shows a first-time visitor the landing page without the app", async () => {
  renderEntry();
  expect(await screen.findByText("landing page")).toBeTruthy();
  await act(async () => { await Promise.resolve(); });
  expect(screen.queryByText("relay app")).toBeNull();
  expect(getMe).toHaveBeenCalled();
  expect(localStorage.getItem(SIGNED_IN_HINT_KEY)).toBeNull();
});

it("leaves the tab title to the landing page", async () => {
  document.title = "landing.page_title";
  renderEntry();
  expect(await screen.findByText("landing page")).toBeTruthy();
  await act(async () => { await Promise.resolve(); });
  expect(document.title).toBe("landing.page_title");
});

it("opens the app after confirming a remembered session", async () => {
  localStorage.setItem(SIGNED_IN_HINT_KEY, "1");
  let confirmSession: () => void = () => {};
  getMe.mockReturnValue(new Promise(resolve => {
    confirmSession = () => resolve({ authenticated: true, user });
  }));
  renderEntry();
  expect(screen.getByRole("status").textContent).toBe("login.checking");
  expect(screen.queryByText("relay app")).toBeNull();
  expect(screen.queryByText("landing page")).toBeNull();
  await act(async () => { confirmSession(); });
  expect(await screen.findByText("relay app")).toBeTruthy();
  expect(document.querySelector(".entry-skeleton--delayed")).toBeNull();
  expect(screen.queryByText("landing page")).toBeNull();
});

it("shows landing when a remembered session has expired", async () => {
  localStorage.setItem(SIGNED_IN_HINT_KEY, "1");
  renderEntry();
  expect(await screen.findByText("landing page")).toBeTruthy();
  expect(screen.queryByText("relay app")).toBeNull();
  expect(localStorage.getItem(SIGNED_IN_HINT_KEY)).toBeNull();
});

it("sends an anonymous visitor to sign-in and saves the protected destination", async () => {
  window.history.replaceState(null, "", "/threads");
  renderEntry();
  expect(await screen.findByText("sign-in screen")).toBeTruthy();
  expect(screen.queryByText("relay app")).toBeNull();
  expect(window.location.pathname).toBe("/login");
  expect(new URLSearchParams(window.location.search).get("returnTo")).toBe("/threads");
});

it("shows sign-in when the visitor follows the landing page link", async () => {
  renderEntry();
  expect(await screen.findByText("landing page")).toBeTruthy();
  act(() => {
    window.history.pushState(null, "", "/login");
    window.dispatchEvent(new Event(APP_NAVIGATION_EVENT));
  });
  expect(document.querySelector(".entry-skeleton--delayed")).toBeNull();
  expect(await screen.findByText("sign-in screen")).toBeTruthy();
  expect(screen.queryByText("relay app")).toBeNull();
});

it("hands over when the session turns out to be signed in, and remembers it", async () => {
  getMe.mockResolvedValue({ authenticated: true, user });
  renderEntry();
  expect(await screen.findByText("relay app")).toBeTruthy();
  expect(localStorage.getItem(SIGNED_IN_HINT_KEY)).toBe("1");
});
