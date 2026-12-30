// Resolves how a runtime reaches the run's permission broker. Each adapter is
// a compiled script beside this module, run with the daemon's own node —
// except Pi's, which `pi` itself loads with `--extension`.
import { fileURLToPath } from "node:url";
import type { PermissionPromptAdapter, PermissionPromptLaunch } from "relay-core";
export { stageGuestPermissionAdapter } from "./guest-adapter.js";

const ADAPTER_SCRIPTS: Record<PermissionPromptAdapter, string> = {
  "claude-mcp": "./claude-mcp.js",
  "codex-app-server": "./codex-app-server.js",
  "opencode-acp": "./opencode-acp.js",
  "antigravity-acp": "./antigravity-acp.js",
  "grok-acp": "./grok-acp.js",
  "pi-extension": "./pi-extension.js",
};

/** The compiled script for one adapter, in dist beside this module. */
export function permissionAdapterScript(adapter: PermissionPromptAdapter): string {
  return fileURLToPath(new URL(ADAPTER_SCRIPTS[adapter], import.meta.url));
}

/** Claude reads its prompt once; this launcher holds its input open for live messages. */
const CLAUDE_LIVE_LAUNCHER = "./claude-stream.js";

export function piConnectionLaunch(): PermissionPromptLaunch {
  return { adapter: "pi-extension", piToolsOnly: true, command: process.execPath,
    args: [fileURLToPath(new URL("./pi-connections.js", import.meta.url))], env: {} };
}

export function permissionAdapterLaunch(
  adapter: PermissionPromptAdapter,
  broker: { readonly env: Record<string, string> },
): PermissionPromptLaunch {
  const launch = { adapter, command: process.execPath, args: [permissionAdapterScript(adapter)], env: { ...broker.env } };
  return adapter === "claude-mcp"
    ? { ...launch, liveLauncher: { command: process.execPath, args: [fileURLToPath(new URL(CLAUDE_LIVE_LAUNCHER, import.meta.url))] } }
    : launch;
}
