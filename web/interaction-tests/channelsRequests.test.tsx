import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ChannelsPage } from "../src/components/ChannelsPage";
import { DialogProvider } from "../src/components/ui/DialogProvider";
import { configurePersonalQueryCache } from "../src/lib/personalQueryCache";

it("loads the routing roster on demand and reuses it when the picker reopens", async () => {
  const integration = {
    id: "channel", displayName: "Telegram account", provider: "telegram", status: "draft",
    config: {}, health: { ok: false, message: "" }, secretKeys: [], secretConfigured: false,
    identityLinkCount: 0, allowedConversationCount: 0, identityLinks: [], allowedConversations: [],
  };
  const fetchRoute = vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "https://relay.test").pathname;
    if (path.endsWith("/chat-integrations")) return Response.json({ integrations: [integration] });
    if (path.endsWith("/agents")) return Response.json({ agents: [] });
    return Response.json({ nodes: [] });
  });
  vi.stubGlobal("fetch", fetchRoute);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configurePersonalQueryCache(client);
  render(<QueryClientProvider client={client}><DialogProvider><ChannelsPage /></DialogProvider></QueryClientProvider>);
  const requests = () => fetchRoute.mock.calls.map(([url]) => new URL(String(url), "https://relay.test").pathname);
  const picker = await screen.findByRole("combobox", { name: "admin.v2.chat_agent_placeholder" });
  expect(requests()).toEqual(["/api/v1/admin/chat-integrations"]);

  fireEvent.keyDown(picker, { key: "ArrowDown" });
  await waitFor(() => expect(requests()).toContain("/api/v1/admin/agents"));
  expect(requests()).not.toContain("/api/v1/admin/daemon-nodes");
  fireEvent.keyDown(picker, { key: "Escape" });
  fireEvent.change(screen.getByRole("textbox", { name: "admin.v2.placeholder_user_id" }), { target: { value: "owner" } });
  fireEvent.keyDown(picker, { key: "ArrowDown" });
  await waitFor(() => expect(requests()).toContain("/api/v1/admin/daemon-nodes"));
  expect(requests().filter(path => path.endsWith("/agents"))).toHaveLength(1);
});

it.each(["feishu", "telegram"])("guides a %s admin through setup, pairing and activation", async (provider) => {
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
  fireEvent.click(screen.getByRole("radio", { name: "Telegram" }));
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
  if (telegram) {
    expect(bodies[0]).toMatchObject({ provider, config: { delivery: "relay" }, secrets: { botToken: "secret" } });
    fireEvent.click(button("chat_register"));
    await screen.findByText("admin.v2.chat_replace");
    fireEvent.click(screen.getAllByRole("button", { name: "admin.v2.chat_register" }).at(-1)!);
    await waitFor(() => expect(requests).toContain("/api/v1/admin/chat-integrations/chat_1/telegram-webhooks"));
  } else {
    expect(bodies[0]).toMatchObject({ provider, config: { appId: "cli_app" },
      secrets: { appSecret: "secret", verificationToken: "verify" } });
  }
  expect(button("chat_check").disabled).toBe(true);
  expect(button("chat_activate").disabled).toBe(true);
  fill(`${provider}-user`, "@alice");
  fill(`${provider}-code`, "pairing-code");
  fireEvent.click(button("channel_link_title"));
  await waitFor(() => expect(button("chat_check").disabled).toBe(false));
  expect(bodies[1]).toEqual({ userId: "@alice", code: "pairing-code" });
  expect(button("chat_activate").disabled).toBe(true);
  fireEvent.click(button("chat_check"));
  await waitFor(() => expect(button("chat_activate").disabled).toBe(false));
  fireEvent.click(button("chat_activate"));
  expect(await screen.findByText("admin.v2.channel_next")).toBeTruthy();
});
