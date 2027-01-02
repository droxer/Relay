import type { AgentName } from "relay-core";

// These programs also run inside BoxLite, where the daemon's own files are
// unavailable. Keep credential reads and provider requests in that environment.
const ACCOUNT_REQUEST = String.raw`
const { readFileSync } = await import("node:fs");
const { join } = await import("node:path");
const env = process.env;
const home = env.HOME || (await import("node:os")).homedir();
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
const reportUsage = async (url, token, headers = {}) => {
  if (typeof token !== "string" || !token.trim()) return;
  try {
    const response = await fetch(url, {
      headers: { ...headers, authorization: "Bearer " + token, "user-agent": "Relay" },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.ok) console.log(JSON.stringify(await response.json()));
  } catch { /* An expired login or rejected request leaves usage unavailable. */ }
};
`;

const CLAUDE_USAGE = ACCOUNT_REQUEST + String.raw`
if (!env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN && !env.CLAUDE_CODE_USE_BEDROCK
    && !env.CLAUDE_CODE_USE_VERTEX && !env.CLAUDE_CODE_USE_FOUNDRY) {
  const dir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  let login = readJson(join(dir, ".credentials.json")).claudeAiOauth;
  if (!login && !env.CLAUDE_CODE_OAUTH_TOKEN && process.platform === "darwin") {
    try {
      const { execFileSync } = await import("node:child_process");
      login = JSON.parse(execFileSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000,
      })).claudeAiOauth;
    } catch { /* A daemon may have no access to the login keychain. */ }
  }
  const savedToken = login?.expiresAt < Date.now() ? undefined : login?.accessToken;
  await reportUsage("https://api.anthropic.com/api/oauth/usage", env.CLAUDE_CODE_OAUTH_TOKEN || savedToken, {
    "anthropic-beta": "oauth-2025-04-20",
  });
}
`;

function piOpenCodeGoUsage(): string {
  return ACCOUNT_REQUEST + `
const auth = readJson(join(env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"), "auth.json"))["opencode-go"];
const key = auth?.type === "api" ? auth.key : undefined;
await reportUsage("https://opencode.ai/inference/go/v1/usage", key || env.OPENCODE_API_KEY);
`;
}

function openCodeUsage(native: boolean): string {
  // OpenCode v2 keeps its Console sign-in in its own store. Its CLI already
  // knows how to read the workspace's Go allowance, so ask it before falling
  // back to the API-key reading older clients use.
  const cli = native
    ? `let cli = "";
try {
  const result = await relayRun(["opencode", "--standalone", "api", "GET", "/api/experimental/usage/limits"], { capture: true, allowFailure: true });
  if (result.code === 0) cli = result.stdout;
} catch { /* An absent or older CLI falls through to the API-key reading. */ }`
    : `let cli = "";
try {
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync("opencode", ["--standalone", "api", "GET", "/api/experimental/usage/limits"], {
    encoding: "utf8", timeout: 6_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
  if (result.status === 0) cli = result.stdout;
} catch { /* An absent or older CLI falls through to the API-key reading. */ }`;
  return `${cli}
let reported = false;
try {
  const response = JSON.parse(cli);
  if (response?.data) {
    console.log(JSON.stringify(response));
    reported = true;
  }
} catch { /* An older CLI has no usage operation. */ }
if (!reported) {
${ACCOUNT_REQUEST}
const auth = readJson(join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode", "auth.json"));
const saved = auth["opencode-go"] || auth.opencode;
const key = saved?.type === "api" ? saved.key : undefined;
await reportUsage("https://opencode.ai/inference/go/v1/usage", key || env.OPENCODE_API_KEY);
}`;
}

function codexUsage(native: boolean): string {
  const invocation = native
    ? `const { nativeCommand } = await import(${JSON.stringify(new URL("./native-command.js", import.meta.url).href)});
const { command, args } = nativeCommand("codex", ["app-server"]);`
    : 'const command = "codex", args = ["app-server"];';
  return invocation + String.raw`
const env = process.env;
if (!env.OPENAI_API_KEY && !env.CODEX_API_KEY) {
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
  child.stdin.on("error", () => child.kill());
  child.on("error", () => lines.close());
  const timer = setTimeout(() => child.kill(), 8_000);
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "relay", version: "1" } } });
    for await (const line of lines) {
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id === 1) {
        if (message.error) break;
        send({ method: "initialized" });
        send({ id: 2, method: "account/read", params: { refreshToken: false } });
      } else if (message.id === 2) {
        if (!["chatgpt", "chatgptAuthTokens"].includes(message.result?.account?.type)) break;
        send({ id: 3, method: "account/rateLimits/read" });
      } else if (message.id === 3) {
        const limits = message.result?.rateLimitsByLimitId?.codex ?? message.result?.rateLimits;
        if (limits) console.log(JSON.stringify(limits));
        break;
      }
    }
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill();
  }
}
`;
}

export function subscriptionUsageCommand(agent: AgentName, native: boolean): string {
  switch (agent) {
    case "codex": return codexUsage(native);
    case "claude": return CLAUDE_USAGE;
    case "pi": return piOpenCodeGoUsage();
    case "opencode": return openCodeUsage(native);
    case "antigravity": return native
      ? 'const result = await relayRun(["agy", "usage", "--json"], { capture: true });\nprocess.stdout.write(result.stdout);'
      : String.raw`
const { spawn } = await import("node:child_process");
const child = spawn("agy", ["usage", "--json"], { stdio: ["ignore", "inherit", "ignore"] });
child.once("error", () => { process.exitCode = 1; });
child.once("close", (code) => { process.exitCode = code ?? 1; });
`;
    case "grok": return "process.exitCode = 1;";
  }
}
