import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ProjectReportLink } from "../src/components/ProjectReportLink";
import { ChannelsPage } from "../src/components/ChannelsPage";
import { DialogProvider } from "../src/components/ui/DialogProvider";
import { configurePersonalQueryCache } from "../src/lib/personalQueryCache";

vi.unmock("@/components/ui/dialog");
vi.mock("../src/lib/features", () => ({ CHANNELS_ENABLED: true }));

beforeEach(() => {
  window.history.replaceState({}, "", "/channels");
});

it("opens a personal channel without fetching admin users, agents or computers", async () => {
  const integration = {
    id: "channel", displayName: "Telegram account", provider: "telegram", status: "draft",
    config: {}, health: { ok: false, message: "" }, secretKeys: [], secretConfigured: false,
    identityLinkCount: 0, allowedConversationCount: 0, identityLinks: [], allowedConversations: [],
  };
  const fetchRoute = vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "https://relay.test").pathname;
    if (path.endsWith("/chat-integrations")) return Response.json({ integrations: [integration] });
    return Response.json({ projects: [] });
  });
  vi.stubGlobal("fetch", fetchRoute);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configurePersonalQueryCache(client);
  render(<QueryClientProvider client={client}><DialogProvider><ChannelsPage /></DialogProvider></QueryClientProvider>);
  const requests = () => fetchRoute.mock.calls.map(([url]) => new URL(String(url), "https://relay.test").pathname);
  fireEvent.click(await screen.findByRole("button", { name: /Telegram account/ }));
  const code = await screen.findByLabelText("admin.v2.channel_code");
  const pairing = within(code.closest("form")!);
  expect(pairing.queryByRole("combobox")).toBeNull();
  expect(pairing.queryByRole("textbox")).toBeNull();
  expect(requests()).toEqual(["/api/v1/chat-integrations", "/api/v1/projects"]);
});

it.each(["feishu", "telegram"])("guides a %s user through setup, pairing and activation", async (provider) => {
  const telegram = provider === "telegram";
  const requests: string[] = [];
  const integration = {
    id: "chat_1", displayName: "Channel Bot", provider, status: "draft",
    config: { ...(telegram ? { delivery: "relay" } : { appId: "cli_app" }), publicBaseUrl: "https://relay.test" }, health: { ok: false, message: "" },
    secretKeys: telegram ? ["botToken", "webhookSecret"] : ["appSecret", "verificationToken"], secretConfigured: true,
    identityLinkCount: 0, allowedConversationCount: 0, identityLinks: [], allowedConversations: [],
  };
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "https://relay.test").pathname;
    if (!init?.method || init.method === "GET") return Response.json({ integrations: [] });
    requests.push(path);
    if (init.body) bodies.push(JSON.parse(String(init.body)));
    if (path.endsWith(`/${provider}-links`)) integration.identityLinkCount = integration.allowedConversationCount = 1;
    if (path.endsWith("/health-checks")) integration.health = { ok: true, message: "Checked" };
    if (path.endsWith("/activations")) integration.status = "active";
    return Response.json({ integration, provisioning: { ok: true, message: "Active" } });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configurePersonalQueryCache(client);
  const { container } = render(<QueryClientProvider client={client}><DialogProvider><ChannelsPage /></DialogProvider></QueryClientProvider>);
  const field = (name: string) => container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const fill = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
  const button = (key: string) => screen.getByRole<HTMLButtonElement>("button", { name: "admin.v2." + key });
  const feishu = await screen.findByRole("radio", { name: /Feishu/ });
  expect(feishu.getAttribute("aria-checked")).toBe("true");
  const guideLink = (provider: string) => screen.getByRole("link", { name: `admin.v2.chat_open_${provider}` });
  expect(guideLink("feishu").getAttribute("href")).toBe("https://open.feishu.cn/app");
  const manual = screen.getByText("admin.v2.feishu_guide");
  const steps = manual.closest("details")!;
  expect(steps.open).toBe(false);
  for (const scope of ["im:message.p2p_msg:readonly", "im:message:send_as_bot"]) {
    const visibleScope = screen.getAllByText(scope).find((node) => !node.closest("details"));
    expect(visibleScope?.getAttribute("translate")).toBe("no");
  }
  fireEvent.click(manual);
  expect(steps.open).toBe(true);
  expect(within(steps).getAllByRole("listitem")).toHaveLength(5);
  expect(within(steps).getByText("admin.v2.feishu_guide_find")).toBeTruthy();
  expect(within(steps).getByText("admin.v2.feishu_guide_silent")).toBeTruthy();
  expect(screen.queryByText("admin.v2.feishu_open_bot")).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "Telegram" }));
  expect(screen.queryByText("admin.v2.feishu_guide")).toBeNull();
  expect(screen.queryByText("im:message:send_as_bot")).toBeNull();
  expect(guideLink("telegram").getAttribute("href")).toBe("https://t.me/BotFather");
  expect(screen.queryByText("admin.v2.chat_credentials_feishu")).toBeNull();
  expect(screen.getByText("admin.v2.chat_public_url_help")).toBeTruthy();
  if (!telegram) fireEvent.click(feishu);
  expect(screen.getByText(`admin.v2.chat_credentials_${provider}`)).toBeTruthy();
  fill("chat-public-base-url", "https://relay.test");
  fireEvent.click(button("chat_create"));
  if (telegram) {
    fill("chat-botToken", "secret");
  } else {
    expect(document.activeElement).toBe(field("chat-appId"));
    fill("chat-appId", "cli_app");
    fill("chat-appSecret", "secret");
    fill("chat-verificationToken", "verify");
  }
  fireEvent.click(button("chat_create"));
  await screen.findByText(`https://relay.test/api/v1/${provider}/events/chat_1`);
  expect(document.activeElement?.getAttribute("data-channel-step")).toBe("callback");
  expect(screen.queryByText("admin.v2.chat_verified")).toBeNull();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  fireEvent.click(button("chat_copy_url"));
  expect(await screen.findByText("admin.v2.chat_copied")).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith(`https://relay.test/api/v1/${provider}/events/chat_1`);
  Reflect.deleteProperty(navigator, "clipboard");
  if (telegram) {
    expect(screen.queryByText("admin.v2.feishu_open_bot")).toBeNull();
    expect(bodies[0]).toMatchObject({ provider, config: { delivery: "relay" }, secrets: { botToken: "secret" } });
    fireEvent.click(button("chat_register"));
    await screen.findByText("admin.v2.chat_replace");
    fireEvent.click(screen.getAllByRole("button", { name: "admin.v2.chat_register" }).at(-1)!);
    await waitFor(() => expect(requests).toContain("/api/v1/chat-integrations/chat_1/telegram-webhooks"));
  } else {
    const openBot = screen.getByRole("link", { name: "admin.v2.feishu_open_bot" });
    expect(openBot.getAttribute("href")).toBe("https://applink.feishu.cn/client/bot/open?appId=cli_app");
    expect(screen.getByText("admin.v2.feishu_guide")).toBeTruthy();
    expect(bodies[0]).toMatchObject({ provider, config: { appId: "cli_app" },
      secrets: { appSecret: "secret", verificationToken: "verify" } });
  }
  expect(button("chat_check").disabled).toBe(true);
  expect(button("chat_activate").disabled).toBe(true);
  if (telegram) {
    expect(field("telegram-user")).toBeNull();
    expect(screen.getByText("admin.v2.telegram_link_help")).toBeTruthy();
  } else {
    expect(field("feishu-user")).toBeNull();
  }
  fill(`${provider}-code`, "pairing-code");
  fireEvent.click(button("channel_link_title"));
  await waitFor(() => expect(button("chat_check").disabled).toBe(false));
  expect(await screen.findByText("admin.v2.chat_verified")).toBeTruthy();
  expect(bodies[1]).toEqual({ code: "pairing-code" });
  expect(button("chat_activate").disabled).toBe(true);
  fireEvent.click(button("chat_check"));
  await waitFor(() => expect(button("chat_activate").disabled).toBe(false));
  fireEvent.click(button("chat_activate"));
  const projects = await screen.findByRole("link", { name: "workflow.open_projects" });
  expect(projects.getAttribute("href")).toBe("/projects");
  const success = projects.closest<HTMLElement>('[data-channel-step="success"]')!;
  expect(document.activeElement).toBe(success);
  expect(within(success).getByText("admin.v2.channel_next")).toBeTruthy();
});

function renderDirectory(directory?: () => Promise<Response>) {
  const integrations = ["telegram", "telegram", "feishu"].map((provider, index) => ({
    id: "channel_" + index, displayName: "Support", provider, status: "active",
    config: { delivery: "relay", publicBaseUrl: "https://relay.test" }, health: { ok: true, message: "" },
    secretKeys: [], secretConfigured: true, identityLinkCount: 1, allowedConversationCount: 1,
    identityLinks: [], allowedConversations: [],
  }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json({ detail: "Invalid token" }, { status: 400 });
    if (String(input).includes("/projects?") && directory) return directory();
    if (String(input).includes("/projects?")) return Response.json({ projects: [
      { name: "Atlas", telegramIntegrationId: "channel_0", feishuIntegrationId: "channel_2" },
      { name: "Northwind", telegramIntegrationId: "channel_1" },
    ] });
    return Response.json({ integrations });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><DialogProvider><ChannelsPage /></DialogProvider></QueryClientProvider>);
}

it("filters same-name channels by provider and project and opens the exact integration", async () => {
  renderDirectory();
  expect(await screen.findAllByText("Atlas")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Telegram 2" }));
  expect(screen.getAllByText("Support")).toHaveLength(2);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "northwind" } });
  fireEvent.click(screen.getByRole("button", { name: /Support/ }));
  expect(window.location.search).toBe("?channel=channel_1");
  fireEvent.click(screen.getByRole("button", { name: "admin.v2.chat_all_channels" }));
  expect(screen.getAllByText("Support")).toHaveLength(1);
  expect(screen.getByText("channel_1")).toBeTruthy();
});

it("keeps creation failures inside the drawer and discards secrets and errors on cancel", async () => {
  renderDirectory();
  const open = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "admin.v2.chat_create" }));
    return within(await screen.findByRole("dialog"));
  };
  const drawer = await open();
  fireEvent.click(drawer.getByRole("radio", { name: "Telegram" }));
  const token = () => document.querySelector<HTMLInputElement>('[name="chat-drawer-botToken"]')!;
  fireEvent.change(document.querySelector('[name="chat-drawer-public-base-url"]')!, { target: { value: "https://relay.test" } });
  fireEvent.change(token(), { target: { value: "temporary" } });
  fireEvent.click(drawer.getByRole("button", { name: "admin.v2.chat_create" }));
  expect(await drawer.findByRole("alert")).toBeTruthy();
  fireEvent.click(drawer.getByRole("button", { name: "admin.v2.cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const reopened = await open();
  expect(token().value).toBe("");
  expect(reopened.queryByRole("alert")).toBeNull();
});

it("clears search with Escape or the clear button, jumps to sections from readiness, and copies the channel ID", async () => {
  renderDirectory();
  expect(await screen.findAllByText("Atlas")).toHaveLength(2);
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "northwind" } });
  expect(screen.getAllByText("Support")).toHaveLength(1);
  fireEvent.keyDown(search, { key: "Escape" });
  expect((search as HTMLInputElement).value).toBe("");
  expect(screen.getAllByText("Support")).toHaveLength(3);

  fireEvent.change(search, { target: { value: "northwind" } });
  fireEvent.click(screen.getByRole("button", { name: "admin.v2.chat_reset" }));
  expect((search as HTMLInputElement).value).toBe("");

  fireEvent.click(screen.getAllByRole("button", { name: /Support/ })[0]);
  const callbackSection = document.querySelector<HTMLDetailsElement>('[data-channel-step="callback"]')!;
  expect(callbackSection.open).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: /admin\.v2\.chat_readiness_callback/ }));
  expect(callbackSection.open).toBe(true);
  expect(document.activeElement).toBe(callbackSection);

  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  fireEvent.click(screen.getByRole("button", { name: "admin.copy" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("channel_0"));
  Reflect.deleteProperty(navigator, "clipboard");
});

it("keeps unknown bindings distinct from unbound during a slow or failed directory read", async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const directory = vi.fn().mockReturnValue(pending);
  renderDirectory(directory);
  const [row] = await screen.findAllByRole("button", { name: /Support/ });
  expect(screen.getByText("admin.v2.chat_metric_bound").parentElement?.textContent).toContain("—");
  fireEvent.click(row);
  expect(screen.getByText("admin.v2.chat_projects_loading")).toBeTruthy();
  expect(screen.queryByText("admin.v2.chat_no_project_bots")).toBeNull();
  finish(new Response("Unavailable", { status: 503 }));
  expect(await screen.findByText("admin.v2.chat_binding_unavailable")).toBeTruthy();
  expect(screen.queryByText("admin.v2.chat_unbound")).toBeNull();
  directory.mockResolvedValueOnce(Response.json({
    projects: [{ id: "atlas", name: "Atlas", telegramIntegrationId: "channel_0" }],
  }));
  fireEvent.click(screen.getByRole("button", { name: "admin.v2.retry" }));
  expect((await screen.findByRole("link", { name: "admin.v2.chat_open_project" })).getAttribute("href")).toBe("/projects/atlas");
});

it("keeps the Automation link available without inventing a zero count", async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  vi.stubGlobal("fetch", () => pending);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><ProjectReportLink projectId="sales" /></QueryClientProvider>);
  expect(screen.getByRole("link", { name: "reports.loading" })).toBeTruthy();
  finish(new Response("Unavailable", { status: 503 }));
  const link = await screen.findByRole("link", { name: "reports.unavailable" });
  expect(link.getAttribute("href")).toBe("/projects/sales?tab=automations");
  expect(screen.queryByText("reports.manage")).toBeNull();
});
