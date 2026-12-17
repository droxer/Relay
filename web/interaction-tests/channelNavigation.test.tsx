import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SideNav } from "../src/components/SideNav";

const flags = vi.hoisted(() => ({ enabled: false }));
vi.mock("../src/lib/features", () => ({ get CHANNELS_ENABLED() { return flags.enabled; } }));

function renderNav(isAdmin: boolean, enabled: boolean, expanded = false) {
  flags.enabled = enabled;
  const navigate = vi.fn();
  render(<SideNav sidenavExpanded={expanded} setSidenavExpanded={vi.fn()} width={200}
    onResize={vi.fn()} onResizeActive={vi.fn()} route="home" onNavigateRoute={navigate}
    hrefForRoute={route => `/${route}`} isAdmin={isAdmin} onLogout={vi.fn()} onOpenCommandMenu={vi.fn()} />);
  return navigate;
}

it.each([true, false])("opens Channels from Resources with the rail expanded=%s", expanded => {
  const navigate = renderNav(true, true, expanded);
  const resources = screen.getByRole("group", { name: "nav.infra" });
  expect(within(resources).getAllByRole("link").map(link => link.getAttribute("href")))
    .toEqual(["/computers", "/skills", "/connections", "/channels"]);
  fireEvent.click(within(resources).getByRole("link", { name: "nav.channels" }));
  expect(navigate).toHaveBeenCalledWith("channels");
});

it("shows admins setup instructions when Channels is off", async () => {
  const navigate = renderNav(true, false);
  fireEvent.click(screen.getByRole("button", { name: "nav.channels" }));
  expect(await screen.findByText("RELAY_CHANNELS_ENABLED=1")).toBeTruthy();
  expect(screen.getByText("NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=1")).toBeTruthy();
  expect(navigate).not.toHaveBeenCalled();
});

it.each([true, false])("shows ordinary users the Channels entry only when enabled on desktop and mobile when enabled=%s", async enabled => {
  renderNav(false, enabled);
  expect(Boolean(screen.queryByRole("link", { name: "nav.channels" }))).toBe(enabled);
  fireEvent.click(screen.getByRole("button", { name: "nav.more_label" }));
  const sheet = await screen.findByRole("navigation", { name: "nav.more_label" });
  expect(Boolean(within(sheet).queryByRole("link", { name: "nav.channels" }))).toBe(enabled);
});

it("opens setup from the mobile More sheet", async () => {
  renderNav(true, false);
  fireEvent.click(screen.getByRole("button", { name: "nav.more_label" }));
  const sheet = await screen.findByRole("navigation", { name: "nav.more_label" });
  fireEvent.click(within(sheet).getByRole("button", { name: "nav.channels" }));
  expect(await screen.findByText("RELAY_CHAT_SECRET_KEY")).toBeTruthy();
});

it("opens the active Channels page from the mobile More sheet", async () => {
  const navigate = renderNav(true, true);
  fireEvent.click(screen.getByRole("button", { name: "nav.more_label" }));
  const sheet = await screen.findByRole("navigation", { name: "nav.more_label" });
  fireEvent.click(within(sheet).getByRole("link", { name: "nav.channels" }));
  expect(navigate).toHaveBeenCalledWith("channels");
});
