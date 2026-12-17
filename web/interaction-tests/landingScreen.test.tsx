import { render, screen, within } from "@testing-library/react";
import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../src/i18n/locales/en/public.json";
import { LandingScreen } from "../src/components/landing/LandingScreen";
import { useWaitlistEnabled } from "../src/hooks/useAuthStatus";

const locale = vi.hoisted(() => ({ language: "en" }));
vi.mock("../src/hooks/useAuthStatus", () => ({ useWaitlistEnabled: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({
  t: (key: string) => key.split(".").reduce<any>((value, part) => value?.[part], en) ?? key,
  i18n: locale,
}) }));

beforeEach(() => {
  locale.language = "en";
  vi.mocked(useWaitlistEnabled).mockReset();
  document.documentElement.setAttribute("data-theme", "dark");
});
afterEach(() => { document.documentElement.removeAttribute("data-theme"); });

it("says what Relay is and shows the real product", () => {
  vi.mocked(useWaitlistEnabled).mockReturnValue(null);
  render(<LandingScreen />);
  expect(screen.getByRole("heading", { level: 1, name: en.landing.headline })).toBeTruthy();
  const heroRegion = screen.getByRole("region", { name: en.landing.headline });
  for (const runtime of ["Codex", "Claude Code", "Google Antigravity", "Grok Build", "OpenCode", "Pi"]) {
    expect(within(heroRegion).getByText(runtime)).toBeTruthy();
  }
  expect(within(heroRegion).getByRole("heading", { name: en.landing.highlight_computers_title })).toBeTruthy();
  expect(within(heroRegion).getByRole("heading", { name: en.landing.highlight_workflows_title })).toBeTruthy();
  expect(within(heroRegion).getByRole("heading", { name: en.landing.highlight_live_title })).toBeTruthy();
  expect(within(heroRegion).getByRole("heading", { name: en.landing.highlight_mcp_title })).toBeTruthy();
  const hero = screen.getByRole("img", { name: en.landing.hero_alt }) as HTMLImageElement;
  expect(hero.getAttribute("src")).toBe("/landing/home.webp");
  expect(screen.getByRole("heading", { name: en.landing.how_title })).toBeTruthy();
  expect(screen.getByRole("heading", { name: en.landing.capabilities_title })).toBeTruthy();
  expect(screen.getByRole("heading", { name: en.landing.cap_workflow_title })).toBeTruthy();
  expect(screen.getByRole("heading", { name: en.landing.cap_mcp_title })).toBeTruthy();
  expect(screen.getByRole("heading", { name: en.landing.tour_threads_title })).toBeTruthy();
  expect(screen.getByRole("img", { name: en.landing.tour_threads_alt }).getAttribute("src")).toBe("/landing/threads.webp");
  expect(screen.getByRole("heading", { name: en.landing.tour_automations_title })).toBeTruthy();
  expect(screen.getByRole("link", { name: en.landing.features_link }).getAttribute("href")).toBe("https://github.com/droxer/Relay#features");
});

it("titles the tab with what Relay does, and hands it back on leaving", () => {
  vi.mocked(useWaitlistEnabled).mockReturnValue(null);
  const { unmount } = render(<LandingScreen />);
  expect(document.title).toBe(en.landing.page_title);
  unmount();
  expect(document.title).toBe(en.app.title);
});

it("leads with request access while the waitlist takes requests", () => {
  vi.mocked(useWaitlistEnabled).mockReturnValue(true);
  render(<LandingScreen />);
  const requests = screen.getAllByRole("link", { name: en.landing.request_access });
  expect(requests.length).toBeGreaterThan(0);
  for (const link of requests) expect(link.getAttribute("href")).toBe("/waitlist");
  expect(screen.getAllByRole("link", { name: en.landing.sign_in })[0].getAttribute("href")).toBe("/login");
});

it("never links to a closed waitlist", () => {
  vi.mocked(useWaitlistEnabled).mockReturnValue(false);
  render(<LandingScreen />);
  expect(screen.queryByRole("link", { name: en.landing.request_access })).toBeNull();
  expect(screen.getAllByRole("link", { name: en.landing.sign_in })[0].getAttribute("href")).toBe("/login");
});

it("links to the open-source repository from the bar, its own section, and the foot", () => {
  vi.mocked(useWaitlistEnabled).mockReturnValue(null);
  render(<LandingScreen />);
  const links = screen.getAllByRole("link").filter((link) => link.getAttribute("href") === "https://github.com/droxer/Relay");
  expect(links.length).toBe(3);
  for (const link of links) {
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  }
  expect(screen.getByRole("heading", { name: en.landing.oss_title })).toBeTruthy();
  expect(screen.queryByText(/git clone|make backend|relay\.local\/install\.sh/)).toBeNull();
});

it("shows the screenshots cut for the active theme", () => {
  vi.mocked(useWaitlistEnabled).mockReturnValue(null);
  document.documentElement.setAttribute("data-theme", "light");
  render(<LandingScreen />);
  const hero = screen.getByRole("img", { name: en.landing.hero_alt });
  expect(hero.getAttribute("src")).toBe("/landing/home-light.webp");
});

it("flips the theme from the bar", () => {
  vi.mocked(useWaitlistEnabled).mockReturnValue(null);
  const onThemeChange = vi.fn();
  render(<LandingScreen onThemeChange={onThemeChange} />);
  fireEvent.click(screen.getByRole("button", { name: en.landing.theme_to_light }));
  expect(onThemeChange).toHaveBeenCalledWith("light");
});

it("shows the add-computer install command in the hero with OS switch and copy", async () => {
  vi.mocked(useWaitlistEnabled).mockReturnValue(null);
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  render(<LandingScreen />);
  const heroRegion = screen.getByRole("region", { name: en.landing.headline });
  expect(within(heroRegion).getByRole("heading", { name: en.landing.quickstart_title })).toBeTruthy();
  expect(within(heroRegion).getByText("curl -fsSL https://get-relay.cc/install.sh | bash")).toBeTruthy();

  fireEvent.click(within(heroRegion).getByRole("button", { name: en.landing.install_copy }));
  expect(writeText).toHaveBeenCalledWith("curl -fsSL https://get-relay.cc/install.sh | bash");

  fireEvent.click(within(heroRegion).getByRole("tab", { name: en.landing.install_windows }));
  expect(within(heroRegion).getByText("irm https://get-relay.cc/install.ps1 | iex")).toBeTruthy();
});

it.each(["en", "zh-CN", "zh-TW"])("links directly to both public policies in %s", (language) => {
  locale.language = language;
  const prefix = language === "en" ? "" : "/" + language;
  vi.mocked(useWaitlistEnabled).mockReturnValue(null);
  render(<LandingScreen />);
  const hero = screen.getByRole("region", { name: en.landing.headline });
  for (const region of [hero, screen.getByRole("contentinfo")]) {
    for (const [name, path] of [[en.landing.terms, "/terms.html"], [en.landing.privacy, "/privacy.html"]]) {
      expect(within(region).getByRole("link", { name }).getAttribute("href")).toBe(prefix + path);
    }
  }
});
