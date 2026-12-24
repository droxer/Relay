import { commandExecution, GROK_MODELS_SIGNED_OUT, nativeWindowsExecution, shellQuote } from "relay-core";
import { defaultModelDiscoveryScript } from "./agent-default-models.js";
import { nativeModelDiscoveryScript } from "./native-discovery.js";
import { providerModelRequestScript } from "./provider-models.js";
import { codexCatalogDiscoveryScript } from "./codex-models.js";
import { agentCredentialEnv, customModelEndpointAgents, runAsAgent, type AgentExecutor, type AgentName } from "relay-core";

// ── Agent model discovery ───────────────────────────────────────────────────
// Asks each runtime which models it offers, so the agent model picker lists
// what this node's CLI can actually run instead of a catalog baked into the
// web app. Every runtime answers from its own source:
//
//   claude  The provider's `/v1/models` gives versioned ids (claude-opus-5-5)
//           when the agent has a key or token; otherwise `claude --help`'s
//           aliases (fable, opus, …) and settings.json `model` stand in.
//           `.claude.json` adds the extra options the signed-in account
//           offers, and settings.json `availableModels` is an allowlist that
//           replaces all of it.
//   codex   `codex debug models`, or the CLI's own models_cache.json; behind
//           a custom OPENAI_BASE_URL, that endpoint's `/models` instead.
//           The catalog carries each model's full instructions (hundreds of
//           KB), so the sweep keeps only the slug/visibility/priority keys.
//   pi      Refresh its catalog, then `pi --list-models` — authenticated providers.
//   opencode  Refresh v1's catalog or query a fresh v2 standalone instance.
//   antigravity  `agy models` — tab-separated model id and label.
//   grok         `grok models` — bulleted model ids and `Default model:` line.
//
// A runtime behind a custom endpoint (a proxy or a compatible provider such
// as DeepSeek) reports only the models that endpoint lists: its vendor's ids
// would fail there. The daemon says so with the `endpoint-models` capability.
//
// Each sweep runs as the agent user with that agent's credentials, exactly
// like preflight, so it works the same in `boxlite` and `none` mode. Discovery
// is best-effort and never throws: a runtime that cannot be asked reports no
// models and the picker falls back to its default and a custom id.

/** Mirrors backend/relay/core/model_policy.py and web/src/lib/agentModels.ts. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]+-]*$/;
const MODEL_ID_MAX_LENGTH = 128;
const MAX_MODEL_DISCOVERY_OUTPUT = 4 * 1024 * 1024;
const DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS = 10_000;
const RECORD_SEPARATOR = "\t";

// Each source prints one `<source>\t<base64 payload>` record. The commands are
// constants; nothing caller-supplied reaches the shell.
const EMIT = `emit() { payload=$(base64 | tr -d '\\n'); if [ -n "$payload" ]; then printf '%s\\t%s\\n' "$1" "$payload"; fi; }`;
// Credentials reach curl as a header on stdin (`-H @-`), never in argv. With
// no key or token in the env, a local computer falls back to Claude Code's own
// saved login — its credentials file, or on macOS the keychain item it writes —
// so the user's existing setup is enough. The token only ever lives in a
// shell variable; nothing from it is emitted.
const CLAUDE_SAVED_LOGIN_TOKEN = [
  "claude_login_token() {",
  '  creds=""; f="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json"',
  '  if [ -f "$f" ]; then creds=$(cat "$f")',
  '  elif [ "$(uname)" = Darwin ] && command -v security >/dev/null 2>&1; then creds=$(security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null); fi',
  `  printf '%s' "$creds" | grep -oE '"accessToken"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n 1 | sed -E 's/.*"([^"]+)"$/\\1/'`,
  "}",
].join("\n");

const ANTHROPIC_MODELS_REQUEST = [
  CLAUDE_SAVED_LOGIN_TOKEN,
  'base="${ANTHROPIC_BASE_URL:-https://api.anthropic.com}"; base="${base%/}"; base="${base%/v1}"',
  `models() { { cat; printf 'anthropic-version: 2023-06-01\\n'; } | node --input-type=module -e ${shellQuote(providerModelRequestScript("claude"))} 2>/dev/null | emit api; }`,
  "oauth() { printf 'authorization: Bearer %s\\nanthropic-beta: oauth-2025-04-20\\n' \"$1\" | models; }",
  "if command -v curl >/dev/null 2>&1; then",
  "  if [ -n \"${ANTHROPIC_API_KEY:-}\" ]; then printf 'x-api-key: %s\\n' \"$ANTHROPIC_API_KEY\" | models",
  "  elif [ -n \"${CLAUDE_CODE_OAUTH_TOKEN:-}\" ]; then oauth \"$CLAUDE_CODE_OAUTH_TOKEN\"",
  "  elif [ -n \"${ANTHROPIC_AUTH_TOKEN:-}\" ]; then printf 'authorization: Bearer %s\\n' \"$ANTHROPIC_AUTH_TOKEN\" | models",
  // The saved login is Anthropic's; it is never sent to another endpoint.
  '  else case "$base" in https://api.anthropic.com) token=$(claude_login_token); if [ -n "$token" ]; then oauth "$token"; fi;; esac',
  "  fi",
  "fi",
].join("\n");

// Only a custom endpoint is asked; the vendor's own catalog comes from the CLI.
const OPENAI_ENDPOINT_MODELS_REQUEST = [
  'base="${OPENAI_BASE_URL:-}"; base="${base%/}"; key="${OPENAI_API_KEY:-${CODEX_API_KEY:-}}"',
  'case "$base" in ""|https://api.openai.com|https://api.openai.com/v1) ;; *)',
  "  if [ -n \"$key\" ] && command -v curl >/dev/null 2>&1; then",
  `    printf 'authorization: Bearer %s\\n' "$key" | node --input-type=module -e ${shellQuote(providerModelRequestScript("codex"))} 2>/dev/null | emit api`,
  "  fi;;",
  "esac",
].join("\n");

// Leave time inside the sweep deadline to read cached models when refreshing
// is slow. Node is also available in the guest and on macOS without `timeout`.
function boundedModelCommand(command: string, args: string[], timeoutMs: number): string {
  const script = `const { spawnSync } = require('node:child_process');
const result = spawnSync(${JSON.stringify(command)}, ${JSON.stringify(args)}, {
  timeout: ${timeoutMs}, killSignal: 'SIGKILL', maxBuffer: ${MAX_MODEL_DISCOVERY_OUTPUT}, stdio: ['ignore', 'pipe', 'ignore'],
});
if (result.status === 0) process.stdout.write(result.stdout);
process.exitCode = result.status === 0 ? 0 : 1;`;
  return `node -e ${shellQuote(script)}`;
}

const MODEL_SOURCES: Record<AgentName, readonly string[]> = {
  claude: [
    `if command -v claude >/dev/null 2>&1; then ${boundedModelCommand("claude", ["--help"], 2_000)} 2>/dev/null | emit help; fi`,
    'f="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"; if [ -f "$f" ]; then emit settings < "$f"; fi',
    // `.claude.json` also holds project history; keep only the cached options.
    'f="${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json"; if [ -f "$f" ]; then tr -d \'\\n\' < "$f" | grep -oE \'"additionalModelOptionsCache":[[:space:]]*\\[([^][]|\\[[^][]*\\])*\\]\' | emit account; fi',
    ANTHROPIC_MODELS_REQUEST,
  ],
  codex: [
    // A proxy's own catalog is authoritative; probing the vendor first can
    // exhaust the sweep deadline before the proxy is ever asked.
    'case "${OPENAI_BASE_URL:-}" in ""|https://api.openai.com|https://api.openai.com/|https://api.openai.com/v1|https://api.openai.com/v1/)',
    `  catalog=""; if command -v codex >/dev/null 2>&1; then catalog=$(${boundedModelCommand("codex", ["debug", "models"], 5_000)} 2>/dev/null); fi`,
    `  printf '%s' "$catalog" | node --input-type=module -e ${shellQuote(codexCatalogDiscoveryScript)} 2>/dev/null | emit catalog;;`,
    'esac',
    OPENAI_ENDPOINT_MODELS_REQUEST,
  ],
  // Metadata-only listing can use an old catalog. Check support before asking
  // Pi to update models, so an older CLI never updates packages by accident.
  pi: [
    "if command -v pi >/dev/null 2>&1; then",
    `  if ${boundedModelCommand("pi", ["update", "--help"], 2_000)} 2>/dev/null | grep -q -- '--models'; then ${boundedModelCommand("pi", ["update", "--models"], 5_000)} >/dev/null 2>&1 || :; fi`,
    "  pi --list-models 2>&1 | emit list",
    "fi",
  ],
  // V1 refreshes its catalog explicitly. V2 has no --refresh: a standalone
  // instance reads current configuration rather than a long-lived service.
  opencode: [
    "if command -v opencode >/dev/null 2>&1; then",
    `  help=$(${boundedModelCommand("opencode", ["models", "--help"], 2_000)} 2>/dev/null)`,
    '  printf "%s" "$help" | emit help',
    '  case "$help" in',
    `    *--refresh*) models=$(${boundedModelCommand("opencode", ["models", "--refresh"], 5_000)} 2>/dev/null) || models=$(opencode models 2>/dev/null);;`,
    `    *--standalone*) models=$(${boundedModelCommand("opencode", ["models", "--standalone"], 5_000)} 2>/dev/null) || models=$(opencode models 2>/dev/null);;`,
    '    *) models=$(opencode models 2>/dev/null);;',
    "  esac",
    "  printf '%s' \"$models\" | emit list",
    "fi",
  ],
  antigravity: ['if command -v agy >/dev/null 2>&1 && models=$(agy models < /dev/null 2>/dev/null); then printf "%s\\n" "$models" | emit list; fi'],
  grok: ['if command -v grok >/dev/null 2>&1 && models=$(grok models < /dev/null 2>/dev/null); then printf "%s\\n" "$models" | emit list; fi'],
};

export function buildModelDiscoveryScript(agent: AgentName): string {
  const defaults = defaultModelDiscoveryScript(agent);
  if (nativeWindowsExecution()) return nativeModelDiscoveryScript(agent) + "\n" + defaults;
  return [EMIT, ...MODEL_SOURCES[agent], `node --input-type=module -e ${shellQuote(defaults)} 2>/dev/null`, "exit 0"].join("\n");
}

/**
 * The last complete list each runtime and provider endpoint returned.
 * A local computer's saved login is short-lived and refreshed only when its
 * runtime runs, so a sweep can find it expired; reusing the last good list
 * keeps the picker on versioned ids instead of flipping back to aliases.
 */
export type ProviderListMemory = Map<string, string>;

/**
 * Ask each of `agents` which models it offers. Agents that report nothing are
 * omitted. `defaultModels` receives configured defaults from the same sweep,
 * including runtimes without a catalog. Best-effort: never throws.
 */
export async function discoverAgentModels(
  execStream: AgentExecutor,
  agents: readonly AgentName[],
  signal?: AbortSignal,
  timeoutMs = DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS,
  providerLists: ProviderListMemory = new Map(),
  defaultModels: Partial<Record<AgentName, string>> = {},
  reasoningEfforts: Partial<Record<AgentName, Record<string, string[]>>> = {},
): Promise<Partial<Record<AgentName, string[]>>> {
  if (signal?.aborted) return {};
  for (const agent of agents) {
    delete defaultModels[agent];
    delete reasoningEfforts[agent];
  }
  const customEndpoints = new Set(customModelEndpointAgents());
  const entries = await Promise.all(agents.map(async (agent) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const discoverySignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const env = Object.fromEntries(agentCredentialEnv(agent));
    const endpoint = agent === "claude" ? env.ANTHROPIC_BASE_URL : agent === "codex" ? env.OPENAI_BASE_URL : undefined;
    const providerKey = `${agent}:${customEndpoints.has(agent) ? endpoint?.trim().replace(/\/+$/, "") : "vendor"}`;
    try {
      const invocation = commandExecution(runAsAgent(buildModelDiscoveryScript(agent)));
      // Run transcript retention may cut a base64 catalog record in half.
      // Read the probe stream with its own bound and discard oversized reports.
      let output = "";
      let overflow = false;
      const result = await execStream(invocation.command, invocation.args, {
        signal: discoverySignal,
        env,
        stdoutRenderer: (chunk) => {
          overflow ||= output.length + chunk.length > MAX_MODEL_DISCOVERY_OUTPUT;
          if (!overflow) output += chunk;
          return "";
        },
      });
      if (result.exit_code !== 0 || overflow) return [agent, []] as const;
      const stdout = output || result.stdout;
      const records = decodeRecords(stdout);
      if (agent === "grok" && records.some(({ source, text }) => source === "list" && grokModelsSignedOut(text))) {
        return [agent, []] as const;
      }
      const configuredDefault = agent === "antigravity"
        ? antigravityDefaultModel(records)
        : agent === "grok"
          ? records.find(({ source }) => source === "default-model")?.text ?? grokDefaultModel(records)
          : records.find(({ source }) => source === "default-model")?.text;
      if (configuredDefault && validModels([configuredDefault]).length) defaultModels[agent] = configuredDefault;
      const fresh = providerListText(stdout);
      if (fresh) providerLists.set(providerKey, fresh);
      const levels: Record<string, string[]> = {};
      const models = parseAgentModels(agent, stdout, providerLists.get(providerKey), {
        customEndpoint: customEndpoints.has(agent), reasoningEfforts: levels,
      });
      if (agent !== "codex" && agent !== "pi") {
        const available = new Set(models);
        const help = records.find(record => record.source === "help")?.text ?? "";
        for (const model of models) levels[model] = runtimeEfforts(agent, model, available, help);
      }
      reasoningEfforts[agent] = levels;
      return [agent, models] as const;
    } catch {
      return [agent, []] as const;
    }
  }));
  return Object.fromEntries(entries.filter(([, models]) => models.length > 0));
}

/** Runtime controls are requests. Providers can further limit a model's budget. */
function runtimeEfforts(agent: Exclude<AgentName, "codex" | "pi">, model: string, models: Set<string>, help: string): string[] {
  const common = ["low", "medium", "high"];
  switch (agent) {
    case "claude": {
      const option = help.match(/--effort\b[\s\S]*?(?=\n\s*--|$)/)?.[0] ?? "";
      const words = option.toLowerCase().split(/[^a-z]+/);
      return [...common, "xhigh", "max"].filter(level => words.includes(level));
    }
    case "grok": return ["minimal", ...common, "xhigh"];
    // OpenCode v2 supports #variant and the ACP effort option.
    case "opencode": return help.includes("--standalone") ? common : [];
    case "antigravity": {
      const levels = ["none", ...common, "xhigh", "max"];
      const base = model.slice(0, model.lastIndexOf("-"));
      if (!levels.some(level => model === `${base}-${level}`)) return [];
      return levels.filter(level => models.has(`${base}-${level}`));
    }
  }
}

/** A complete provider response, including an authoritative empty list. */
export function providerListText(stdout: string): string | undefined {
  return decodeRecords(stdout)
    .filter((record) => record.source === "api" && Array.isArray(parseJsonObject(record.text)?.data))
    .map((record) => record.text)
    .at(-1);
}

/**
 * Turn one agent's sweep output into its model ids, in the runtime's order.
 * `rememberedProviderList` stands in when this sweep could not reach the provider.
 */
export function parseAgentModels(
  agent: AgentName,
  stdout: string,
  rememberedProviderList?: string,
  { customEndpoint = false, reasoningEfforts }: { customEndpoint?: boolean; reasoningEfforts?: Record<string, string[]> } = {},
): string[] {
  const records = decodeRecords(stdout);
  const texts = (source: string) => records.filter((record) => record.source === source).map((record) => record.text);
  const providerLists = providerListText(stdout)
    ? texts("api")
    : rememberedProviderList ? [rememberedProviderList] : [];
  // Behind a custom endpoint only what that endpoint lists can run.
  if (customEndpoint) return validModels(providerLists.flatMap(providerListModels));
  switch (agent) {
    case "claude":
      return validModels(claudeModels({
        helps: texts("help"),
        settingsFiles: texts("settings"),
        accounts: texts("account"),
        providerLists,
      }));
    case "codex":
      return validModels(texts("catalog").flatMap(text => codexCatalogModels(text, reasoningEfforts)));
    case "pi":
      return validModels(texts("list").flatMap(text => piListedModels(text, reasoningEfforts)));
    case "opencode":
      return validModels(texts("list").flatMap(openCodeListedModels));
    case "antigravity":
      return validModels(texts("list").flatMap(antigravityListedModels).map(({ id }) => id));
    case "grok":
      return validModels(texts("list").flatMap(grokListedModels));
  }
}

/** The `provider/model` ids in `opencode models` output, one per line. */
export function openCodeListedModels(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[^\s/]+\/\S+$/.test(line));
}

type DiscoveryRecord = { source: string; text: string };

function decodeRecords(stdout: string): DiscoveryRecord[] {
  const records: DiscoveryRecord[] = [];
  for (const line of stdout.split("\n")) {
    const [source, payload] = line.trim().split(RECORD_SEPARATOR);
    if (!source || !payload) continue;
    records.push({ source, text: Buffer.from(payload, "base64").toString("utf8") });
  }
  return records;
}

function antigravityListedModels(text: string): Array<{ id: string; label: string }> {
  return text.split(/\r?\n/).flatMap((line) => {
    const [id, label] = line.split("\t").map((part) => part.trim());
    return id && label ? [{ id, label }] : [];
  });
}

function antigravityDefaultModel(records: DiscoveryRecord[]): string | undefined {
  const configured = records.find(({ source }) => source === "default-model-label")?.text;
  if (!configured) return undefined;
  const catalog = records.filter(({ source }) => source === "list").flatMap(({ text }) => antigravityListedModels(text));
  if (catalog.some(({ id }) => id === configured)) return configured;
  const matches = validModels(catalog.filter(({ label }) => label === configured).map(({ id }) => id));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Model ids from `grok models` (`* grok-4.7 (default)` / `- grok-4.6`). */
export function grokListedModels(text: string): string[] {
  if (grokModelsSignedOut(text)) return [];
  const models: string[] = [];
  let inAvailable = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!inAvailable) {
      if (/^Available models\s*:/i.test(trimmed)) inAvailable = true;
      continue;
    }
    const match = /^[*-]\s+(\S+)/.exec(trimmed);
    if (match) models.push(match[1]);
  }
  return models;
}

function grokModelsSignedOut(text: string): boolean {
  return text.trimStart().startsWith(GROK_MODELS_SIGNED_OUT);
}

function grokDefaultModel(records: DiscoveryRecord[]): string | undefined {
  for (const record of records) {
    if (record.source !== "list") continue;
    const match = /^\s*Default model\s*:\s*(\S+)/im.exec(record.text);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function claudeModels(sources: {
  helps: string[];
  settingsFiles: string[];
  accounts: string[];
  providerLists: string[];
}): string[] {
  const settings = sources.settingsFiles.map(parseJsonObject);
  // `availableModels` is the runtime's own allowlist; when set it is the menu.
  const allowed = settings.flatMap((entry) => stringArray(entry?.availableModels));
  if (allowed.length > 0) return allowed;
  const accountModels = sources.accounts.flatMap(claudeAccountModels);
  // The provider's list names each model with its version (claude-opus-5-5);
  // the bare aliases only say "latest", so they are the fallback.
  const versioned = sources.providerLists.flatMap(providerListModels);
  if (versioned.length > 0) return [...versioned, ...accountModels];
  const configured = settings.map((entry) => entry?.model).filter((model): model is string => typeof model === "string");
  return [...sources.helps.flatMap(claudeHelpAliases), ...configured, ...accountModels];
}

/** The `value`s of the model options Claude caches for the signed-in account. */
export function claudeAccountModels(text: string): string[] {
  const options = parseJsonObject(`{${text}}`)?.additionalModelOptionsCache;
  if (!Array.isArray(options)) return [];
  return options.flatMap((option: unknown) => {
    const value = option && typeof option === "object" ? (option as Record<string, unknown>).value : undefined;
    return typeof value === "string" ? [value] : [];
  });
}

/** The ids in a models page — Anthropic's `/v1/models` and OpenAI-style `/models` share `data[].id`. */
export function providerListModels(text: string): string[] {
  const data = parseJsonObject(text)?.data;
  if (!Array.isArray(data)) return [];
  return data.flatMap((model: unknown) => {
    const id = model && typeof model === "object" ? (model as Record<string, unknown>).id : undefined;
    return typeof id === "string" ? [id] : [];
  });
}

/** The quoted aliases in the `--model` option's description. */
export function claudeHelpAliases(help: string): string[] {
  const lines = help.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*--model\b/.test(line));
  if (start < 0) return [];
  const description: string[] = [lines[start]];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*-/.test(line)) break;
    description.push(line);
  }
  return [...description.join(" ").matchAll(/'([^'\s]+)'/g)].map((match) => match[1]);
}

/**
 * Codex's catalog, as the sweep's `"key":value` token stream: each `slug`
 * opens a model, and the first `visibility`/`priority` after it are that
 * model's own (nested objects come later in each entry). Hidden internal
 * models are not offered.
 */
export function codexCatalogModels(tokens: string, efforts?: Record<string, string[]>): string[] {
  const models: Array<{ slug: string; visibility?: string; priority?: number }> = [];
  for (const line of tokens.split(/\r?\n/)) {
    const token = /^"(slug|visibility|priority)":\s*(?:"([^"]*)"|(-?\d+))$/.exec(line.trim());
    const current = models[models.length - 1];
    if (!token) {
      const prefix = '"supported_reasoning_levels":';
      if (efforts && current && current.visibility !== "hide" && line.startsWith(prefix) && validModels([current.slug]).length) {
        const levels = parseJsonObject(`{${line}}`)?.supported_reasoning_levels;
        efforts[current.slug] = stringArray(levels);
      }
      continue;
    }
    const [, key, text, number] = token;
    if (key === "slug" && text !== undefined) models.push({ slug: text });
    else if (key === "visibility" && current && current.visibility === undefined) current.visibility = text;
    else if (key === "priority" && current && current.priority === undefined && number !== undefined) current.priority = Number(number);
  }
  return models
    .filter((model) => model.visibility !== "hide")
    .map((model, index) => ({ slug: model.slug, rank: model.priority ?? Infinity, index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((model) => model.slug);
}

/** Pi's `provider  model  context …` table, as the `provider/model` ids `--model` takes. */
export function piListedModels(text: string, efforts?: Record<string, string[]>): string[] {
  const models: string[] = [];
  let inTable = false;
  for (const line of text.split(/\r?\n/)) {
    const [provider, model, , , thinking] = line.trim().split(/\s+/);
    if (!inTable) {
      inTable = provider === "provider" && model === "model";
      continue;
    }
    if (!provider || !model) continue;
    const id = `${provider}/${model}`;
    models.push(id);
    if (efforts && validModels([id]).length) {
      efforts[id] = thinking === "yes" ? ["off", "minimal", "low", "medium", "high", "xhigh", "max"] : [];
    }
  }
  return models;
}

function validModels(models: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of models) {
    const model = raw.trim();
    if (!model || model.length > MODEL_ID_MAX_LENGTH || !MODEL_ID.test(model) || seen.has(model)) continue;
    seen.add(model);
    result.push(model);
  }
  return result;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
