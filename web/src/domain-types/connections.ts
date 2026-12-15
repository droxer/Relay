export interface ServiceConnection {
  id: string;
  provider: string;
  identity: string;
  label: string;
  readMessageBodies?: boolean;
  status: "connected" | "reconnect_required" | "disconnected";
  actions: string[];
}
export interface ConnectionProvider { id: string; name: string; configured: boolean; actions: string[] }
export interface ConnectionGrant { id?: string; revision?: number; connectionId: string; resources: string[]; actions: string[] }
export type ConnectionTarget = "thread" | "task" | "automation";

export function mailProviderName(provider: string): string | undefined {
  if (provider === "gmail") return "Gmail";
}

const AUTHORIZATION_RESULTS = ["connected", "cancelled", "failed", "organization_policy", "mailbox_unavailable",
  "identity_mismatch", "offline_access_required", "permissions_required"] as const;

export function readConnectionResult(params: URLSearchParams) {
  const result = AUTHORIZATION_RESULTS.find(value => value === params.get("connectionResult"));
  if (!result) return null;
  const id = params.get("connectionResultId");
  const validId = id && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
  return { result, id: result === "connected" && validId ? id : null };
}

// Older connections advertised all supported actions before the owner chose
// a scope. Only an explicit mailbox opt-in can preselect body access.
export function initialConnectionScope(connection: ServiceConnection) {
  if (connection.provider !== "gmail") return { resources: [], actions: connection.actions };
  const actions = connection.actions.filter(action => action === "gmail.list_messages"
    || (action === "gmail.get_message" && connection.readMessageBodies === true));
  return { resources: ["inbox"], actions };
}
