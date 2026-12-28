import type { ChatIntegration, ChatIntegrationsResponse, ChatProvider } from "../types.ts";
import { apiJson } from "./client.ts";

export function listChatIntegrations(signal?: AbortSignal): Promise<ChatIntegrationsResponse> {
  return apiJson<ChatIntegrationsResponse>("/chat-integrations", { signal });
}

export function createChatIntegration(input: {
  provider: ChatProvider;
  displayName: string;
  tenantId?: string;
  secrets?: Record<string, string>;
  config?: Record<string, string | number | boolean>;
}): Promise<{ integration: ChatIntegration }> {
  return apiJson<{ integration: ChatIntegration }>("/chat-integrations", {
    method: "POST",
    body: input,
  });
}

export function checkChatIntegration(integrationId: string): Promise<{ integration: ChatIntegration }> {
  return apiJson<{ integration: ChatIntegration }>(
    `/chat-integrations/${encodeURIComponent(integrationId)}/health-checks`,
    { method: "POST" },
  );
}

export function updateChatIntegration(
  integrationId: string,
  input: { displayName?: string; tenantId?: string; secrets?: Record<string, string>; config?: Record<string, string | number | boolean> },
): Promise<{ integration: ChatIntegration }> {
  return apiJson<{ integration: ChatIntegration }>(
    `/chat-integrations/${encodeURIComponent(integrationId)}`,
    { method: "PATCH", body: input },
  );
}

export function activateChatIntegration(
  integrationId: string,
): Promise<{ integration: ChatIntegration; provisioning: { ok: boolean; message: string } }> {
  return apiJson<{ integration: ChatIntegration; provisioning: { ok: boolean; message: string } }>(
    `/chat-integrations/${encodeURIComponent(integrationId)}/activations`,
    { method: "POST" },
  );
}

export function rotateTelegramWebhookSecret(
  integrationId: string,
): Promise<{ integration: ChatIntegration; provisioning: { ok: boolean; message: string } }> {
  return apiJson<{ integration: ChatIntegration; provisioning: { ok: boolean; message: string } }>(
    `/chat-integrations/${encodeURIComponent(integrationId)}/webhook-secret-rotations`,
    { method: "POST" },
  );
}

export function registerTelegramWebhook(integrationId: string) {
  return apiJson<{ integration: ChatIntegration; provisioning: { ok: boolean; message: string } }>(
    `/chat-integrations/${encodeURIComponent(integrationId)}/telegram-webhooks`,
    { method: "POST" },
  );
}

export function linkChannelAccount(
  integrationId: string,
  pairing: { provider: "telegram" | "feishu"; code: string },
): Promise<{ integration: ChatIntegration }> {
  const { provider, ...body } = pairing;
  return apiJson<{ integration: ChatIntegration }>(
    `/chat-integrations/${encodeURIComponent(integrationId)}/${provider}-links`,
    { method: "POST", body },
  );
}

export function deleteChatIdentityLink(integrationId: string, linkId: string): Promise<{ integration: ChatIntegration }> {
  return apiJson<{ integration: ChatIntegration }>(
    `/chat-integrations/${encodeURIComponent(integrationId)}/identity-links/${encodeURIComponent(linkId)}`,
    { method: "DELETE" },
  );
}

export function deleteChatAllowedConversation(
  integrationId: string,
  conversationRecordId: string,
): Promise<{ integration: ChatIntegration }> {
  return apiJson<{ integration: ChatIntegration }>(
    `/chat-integrations/${encodeURIComponent(integrationId)}/allowed-conversations/${encodeURIComponent(conversationRecordId)}`,
    { method: "DELETE" },
  );
}

export function bindChannelProjectBot(
  integrationId: string,
  projectId: string | null,
  expectedSourceProjectId: string | null,
  expectedDestinationChannelId: string | null,
): Promise<{
  integration: ChatIntegration;
  boundProject: { id: string; name: string; botName?: string } | null;
}> {
  return apiJson(
    `/chat-integrations/${encodeURIComponent(integrationId)}/project-bot`,
    { method: "PUT", body: { projectId, expectedSourceProjectId, expectedDestinationChannelId } },
  );
}
