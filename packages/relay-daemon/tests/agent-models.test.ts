import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AgentName } from "relay-core";
import {
  providerListModels,
  buildModelDiscoveryScript,
  claudeAccountModels,
  claudeHelpAliases,
  codexCatalogModels,
  discoverAgentModels,

  parseAgentModels,
  piListedModels,
} from "../src/agent-models.js";

type ExecResult = { exit_code: number; stdout: string; stderr: string };

function record(source: string, text: string): string {
  return `${source}\t${Buffer.from(text, "utf8").toString("base64")}\n`;
}

const CLAUDE_HELP = `Options:
  --fallback-model <model>              Enable automatic fallback to specified
                                        model(s) when the default model is
                                        overloaded (e.g. 'haiku')
  --model <model>                       Model for the current session. Provide
                                        an alias for the latest model (e.g.
                                        'fable', 'opus', or 'sonnet') or a
                                        model's full name.
  --permission-mode <mode>              Permission mode (e.g. 'plan')
`;

/** What the sweep's grep keeps from Claude's `.claude.json`. */
const CLAUDE_ACCOUNT_CACHE = `"additionalModelOptionsCache": [    {      "value": "claude-fable-5-1[1m]",      "label": "Fable",      "description": "Fable 5.1"    },    {"value":"claude-opus-5-5","label":"Opus"}  ]`;

const ANTHROPIC_MODELS = JSON.stringify({
  data: [
    { type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5" },
    { type: "model", id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5" },
    { type: "model", id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5" },
  ],
  has_more: false,
});

/** What the sweep's grep keeps from `codex debug models`. */
function codexTokens(models: Array<Record<string, string | number>>): string {
  return models.flatMap((model) => Object.entries(model).map(([key, value]) => `"${key}":${JSON.stringify(value)}`)).join("\n");
}

const CODEX_CATALOG = codexTokens([
  { slug: "gpt-6-luna", visibility: "list", priority: 4 },
  { slug: "gpt-reserve", visibility: "hide", priority: 4 },
  { slug: "gpt-5.6-luna", visibility: "list", priority: 9 },
  { slug: "gpt-5.6-terra", visibility: "list", priority: 8 },
]);

const PI_TABLE = `provider    model                       context  max-out  thinking  images
anthropic   claude-haiku-4-5            200K     64K      yes       yes
openai      gpt-5                       400K     128K     yes       yes
`;

describe("agent model discovery", () => {
  // Discovery reads the same endpoint environment as a real run. Pin vendor
  // defaults rather than inheriting a developer's proxy from Relay's dotenv.
  const vendorEndpoints = {
    ANTHROPIC_BASE_URL: "https://api.anthropic.com",
    OPENAI_BASE_URL: "https://api.openai.com/v1",
  };
  const savedEndpoints = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const [key, value] of Object.entries(vendorEndpoints)) {
      savedEndpoints.set(key, process.env[key]);
      process.env[key] = value;
    }
  });
  afterEach(() => {
    for (const [key, value] of savedEndpoints) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedEndpoints.clear();
  });

  it("reads Claude's aliases from the --model option only", () => {
    assert.deepEqual(claudeHelpAliases(CLAUDE_HELP), ["fable", "opus", "sonnet"]);
    assert.deepEqual(claudeHelpAliases("Usage: claude"), []);
  });

  it("lets Claude's availableModels setting replace the help aliases", () => {
    const stdout = record("help", CLAUDE_HELP)
      + record("settings", JSON.stringify({ availableModels: ["opus", "claude-opus-5-5"], model: "sonnet" }));
    assert.deepEqual(parseAgentModels("claude", stdout), ["opus", "claude-opus-5-5"]);
  });

  it("adds Claude's configured model after its aliases", () => {
    const stdout = record("help", CLAUDE_HELP) + record("settings", JSON.stringify({ model: "claude-opus-5-5" }));
    assert.deepEqual(parseAgentModels("claude", stdout), ["fable", "opus", "sonnet", "claude-opus-5-5"]);
  });

  it("reads the model options Claude caches for the signed-in account", () => {
    assert.deepEqual(claudeAccountModels(CLAUDE_ACCOUNT_CACHE), ["claude-fable-5-1[1m]", "claude-opus-5-5"]);
    assert.deepEqual(claudeAccountModels('"additionalModelOptionsCache": []'), []);
    assert.deepEqual(claudeAccountModels("not json"), []);
  });

  it("reads the provider's model list", () => {
    assert.deepEqual(providerListModels(ANTHROPIC_MODELS), ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
    assert.deepEqual(providerListModels('{"type":"error","error":{"type":"authentication_error"}}'), []);
    assert.deepEqual(providerListModels("<html>"), []);
  });

  it("offers Claude's versioned models from the provider instead of bare aliases", () => {
    const stdout = record("help", CLAUDE_HELP)
      + record("settings", JSON.stringify({ model: "opus" }))
      + record("account", CLAUDE_ACCOUNT_CACHE)
      + record("api", ANTHROPIC_MODELS);
    assert.deepEqual(parseAgentModels("claude", stdout), [
      "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
      "claude-fable-5-1[1m]",
    ]);
  });

  it("falls back to Claude's aliases when the provider cannot be asked", () => {
    const stdout = record("help", CLAUDE_HELP) + record("account", CLAUDE_ACCOUNT_CACHE);
    assert.deepEqual(parseAgentModels("claude", stdout), ["fable", "opus", "sonnet", "claude-fable-5-1[1m]", "claude-opus-5-5"]);
  });

  it("keeps Claude's availableModels allowlist as the whole menu", () => {
    const stdout = record("settings", JSON.stringify({ availableModels: ["sonnet"] }))
      + record("account", CLAUDE_ACCOUNT_CACHE)
      + record("api", ANTHROPIC_MODELS);
    assert.deepEqual(parseAgentModels("claude", stdout), ["sonnet"]);
  });

  it("asks the provider for Claude's models without putting the credential in argv", () => {
    const script = buildModelDiscoveryScript("claude");
    assert.match(script, /\/v1\/models/);
    assert.ok(script.includes("@-"));
    assert.doesNotMatch(script, /curl[^\n]*\$(ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_AUTH_TOKEN)/);
    assert.match(script, /additionalModelOptionsCache/);
  });

  it("uses Claude Code's saved login with a versioned base URL without exposing the token", async () => {
    const script = buildModelDiscoveryScript("claude");
    assert.match(script, /\.credentials\.json/);
    assert.match(script, /security find-generic-password -s "Claude Code-credentials" -w/);
    assert.doesNotMatch(script, /curl[^\n]*\$token/);

    // Run the real sweep against a fake saved login and a stub curl that
    // echoes the headers it read from stdin: the token must arrive there.
    const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, symlinkSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { execFileSync } = await import("node:child_process");
    const root = mkdtempSync(join(tmpdir(), "claude-login-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, "node"));
    writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "saved-login-token" } }));
    writeFileSync(join(bin, "curl"), `#!/bin/sh\nfor url do :; done\n[ "$url" = 'https://api.anthropic.com/v1/models?limit=1000' ] || exit 1\nheaders=$(cat)\ncase "$headers" in *"Bearer saved-login-token"*) printf '%s' '${ANTHROPIC_MODELS}';; esac\n`);
    chmodSync(join(bin, "curl"), 0o755);
    const stdout = execFileSync("bash", ["-c", script], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ANTHROPIC_BASE_URL: "https://api.anthropic.com/v1/" },
    }).toString();
    assert.deepEqual(parseAgentModels("claude", stdout), ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
    assert.doesNotMatch(stdout, /saved-login-token/);
  });

  it("offers Codex's listed models in catalog priority order and hides internal ones", () => {
    assert.deepEqual(codexCatalogModels(CODEX_CATALOG), ["gpt-6-luna", "gpt-5.6-terra", "gpt-5.6-luna"]);
    assert.deepEqual(codexCatalogModels("not a catalog"), []);
  });

  it("keeps each Codex model's own visibility over a nested one", () => {
    const tokens = codexTokens([
      { slug: "gpt-6-luna", visibility: "hide", priority: 4 },
      { slug: "gpt-6-luna-upgrade", visibility: "list", priority: 1 },
    ]) + '\n"visibility":"list"\n"priority":0';
    assert.deepEqual(codexCatalogModels(tokens), ["gpt-6-luna-upgrade"]);
  });

  it("keeps reasoning levels with their own visible Codex model", () => {
    const catalog = [
      '"slug":"small"', '"supported_reasoning_levels":["low"]',
      '"slug":"internal"', '"visibility":"hide"', '"supported_reasoning_levels":["high"]',
      '"slug":"large"', '"supported_reasoning_levels":["medium","high"]',
    ].join("\n");
    const reasoningEfforts = {};
    parseAgentModels("codex", record("catalog", catalog), undefined, { reasoningEfforts });
    assert.deepEqual(reasoningEfforts, { small: ["low"], large: ["medium", "high"] });
  });

  it("dedupes the Codex CLI catalog against its cache file", () => {
    const stdout = record("catalog", CODEX_CATALOG) + record("catalog", CODEX_CATALOG);
    assert.deepEqual(parseAgentModels("codex", stdout), ["gpt-6-luna", "gpt-5.6-terra", "gpt-5.6-luna"]);
  });

  it("qualifies Pi's listed models by provider and ignores text before the table", () => {
    assert.deepEqual(
      piListedModels(`Warning: something\n${PI_TABLE}`),
      ["anthropic/claude-haiku-4-5", "openai/gpt-5"],
    );
    assert.deepEqual(piListedModels("No models available."), []);
  });

  it("drops ids the model policy would refuse without clipping large catalogs", () => {
    const catalog = codexTokens([
      { slug: "bad id" },
      { slug: "-leading-dash" },
      { slug: "x".repeat(129) },
      ...Array.from({ length: 500 }, (_, index) => ({ slug: `m-${index}` })),
    ]);
    const models = parseAgentModels("codex", record("catalog", catalog));
    assert.deepEqual(models, Array.from({ length: 500 }, (_, index) => `m-${index}`));
  });

  it("reads the whole model catalog independently of the run transcript", async () => {
    const expected = Array.from({ length: 500 }, (_, index) => `provider/model-${index}`);
    const stdout = record("list", expected.join("\n"));
    const exec: Parameters<typeof discoverAgentModels>[0] = async (_cmd, _args, options) => {
      for (let offset = 0; offset < stdout.length; offset += 1024) {
        options?.stdoutRenderer?.(stdout.slice(offset, offset + 1024));
      }
      return { exit_code: 0, stdout: stdout.slice(0, 80) + "\n[... output omitted ...]\n", stderr: "" };
    };
    assert.deepEqual(await discoverAgentModels(exec, ["opencode"]), { opencode: expected });
  });

  it("reports a configured default even when the runtime has no model catalog", async () => {
    const defaults: Partial<Record<AgentName, string>> = {};
    const exec = async (): Promise<ExecResult> => ({
      exit_code: 0, stdout: record("default-model", "configured-model"), stderr: "",
    });
    assert.deepEqual(await discoverAgentModels(exec, ["codex"], undefined, undefined, undefined, defaults), {});
    assert.deepEqual(defaults, { codex: "configured-model" });
    const invalid = async (): Promise<ExecResult> => ({
      exit_code: 0, stdout: record("default-model", "bad model"), stderr: "",
    });
    await discoverAgentModels(invalid, ["codex"], undefined, undefined, undefined, defaults);
    assert.deepEqual(defaults, {}, "a removed or invalid setting must clear the previous report");
  });

  it("resolves the saved Antigravity model against its live catalog", async () => {
    const defaults: Partial<Record<AgentName, string>> = {};
    const list = record("list", "gemini-test\tGemini Test Flash\ngemini-other\tGemini Other");
    for (const [configured, expected] of [
      ["Gemini Test Flash", { antigravity: "gemini-test" }],
      ["gemini-other", { antigravity: "gemini-other" }],
      ["Gemini Missing", {}],
    ] as const) {
      const exec = async (): Promise<ExecResult> => ({
        exit_code: 0, stdout: list + record("default-model-label", configured), stderr: "",
      });
      assert.deepEqual(await discoverAgentModels(exec, ["antigravity"], undefined, undefined, undefined, defaults), {
        antigravity: ["gemini-test", "gemini-other"],
      });
      assert.deepEqual(defaults, expected);
    }
  });

  it("asks each runtime with its own credentials and omits runtimes that report nothing", async () => {
    const outputs: Partial<Record<AgentName, string>> = {
      codex: record("catalog", CODEX_CATALOG),
      pi: "",
    };
    const calls: Array<{ script: string; env?: Record<string, string> }> = [];
    const exec = async (_cmd: string, args?: string[], options?: { env?: Record<string, string> }): Promise<ExecResult> => {
      const script = args?.[1] ?? "";
      calls.push({ script, env: options?.env });
      const agent = script.includes("models_cache.json") ? "codex" : "pi";
      return { exit_code: 0, stdout: outputs[agent] ?? "", stderr: "" };
    };
    const models = await discoverAgentModels(exec, ["codex", "pi"]);
    assert.deepEqual(models, { codex: ["gpt-6-luna", "gpt-5.6-terra", "gpt-5.6-luna"] });
    assert.equal(calls.length, 2);
    assert.ok(calls.every((call) => call.env !== undefined));
  });

  it("keeps Claude's last versioned list when its saved login has since expired", async () => {
    const sweeps = [
      record("help", CLAUDE_HELP) + record("api", ANTHROPIC_MODELS),
      record("help", CLAUDE_HELP) + record("account", CLAUDE_ACCOUNT_CACHE),
    ];
    const exec = async (): Promise<ExecResult> => ({ exit_code: 0, stdout: sweeps.shift() ?? "", stderr: "" });
    const memory = new Map();
    const first = await discoverAgentModels(exec, ["claude"], undefined, undefined, memory);
    const second = await discoverAgentModels(exec, ["claude"], undefined, undefined, memory);
    assert.deepEqual(first.claude, ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
    assert.deepEqual(second.claude, ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1[1m]"]);
  });

  it("discovers and remembers custom endpoint models without adding vendor catalogs", async () => {
    process.env.ANTHROPIC_BASE_URL = "https://models.test/anthropic";
    process.env.OPENAI_BASE_URL = "https://models.test/v1";
    const provider = JSON.stringify({ data: [{ id: "endpoint-model" }] });
    const memory = new Map();
    let fresh = true;
    const exec = async (_cmd: string, args?: string[]): Promise<ExecResult> => {
      const vendor = args?.[1]?.includes("models_cache.json")
        ? record("catalog", CODEX_CATALOG)
        : record("help", CLAUDE_HELP) + record("account", CLAUDE_ACCOUNT_CACHE);
      return { exit_code: 0, stdout: vendor + (fresh ? record("api", provider) : ""), stderr: "" };
    };
    const expected = { claude: ["endpoint-model"], codex: ["endpoint-model"] };
    assert.deepEqual(await discoverAgentModels(exec, ["claude", "codex"], undefined, undefined, memory), expected);
    fresh = false;
    assert.deepEqual(await discoverAgentModels(exec, ["claude", "codex"], undefined, undefined, memory), expected);
  });

  it("offers only the endpoint's own models behind a custom endpoint", () => {
    const deepseek = JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] });
    const claude = record("help", CLAUDE_HELP) + record("account", CLAUDE_ACCOUNT_CACHE) + record("api", deepseek);
    assert.deepEqual(parseAgentModels("claude", claude, undefined, { customEndpoint: true }), ["deepseek-chat", "deepseek-reasoner"]);
    const codex = record("catalog", CODEX_CATALOG) + record("api", deepseek);
    assert.deepEqual(parseAgentModels("codex", codex, undefined, { customEndpoint: true }), ["deepseek-chat", "deepseek-reasoner"]);
    // Nothing listed: no vendor ids leak through.
    assert.deepEqual(parseAgentModels("claude", record("help", CLAUDE_HELP), undefined, { customEndpoint: true }), []);
    // The vendor's own Codex catalog is unaffected by an api record it never asked for.
    assert.deepEqual(parseAgentModels("codex", record("catalog", CODEX_CATALOG)), ["gpt-6-luna", "gpt-5.6-terra", "gpt-5.6-luna"]);
  });

  it("never sends Claude Code's saved login to a custom endpoint", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, chmodSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { execFileSync } = await import("node:child_process");
    const root = mkdtempSync(join(tmpdir(), "claude-proxy-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "saved-login-token" } }));
    const seen = join(root, "seen");
    writeFileSync(join(bin, "curl"), `#!/bin/sh\ncat >> "${seen}"\n`);
    chmodSync(join(bin, "curl"), 0o755);
    writeFileSync(seen, "");
    execFileSync("bash", ["-c", buildModelDiscoveryScript("claude")], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic" },
    });
    const { readFileSync } = await import("node:fs");
    assert.doesNotMatch(readFileSync(seen, "utf8"), /saved-login-token/);
  });

  it("asks a custom OpenAI-compatible endpoint for Codex's models with the key on stdin", () => {
    const script = buildModelDiscoveryScript("codex");
    assert.match(script, /OPENAI_BASE_URL/);
    assert.ok(script.includes("/models"));
    assert.doesNotMatch(script, /curl[^\n]*\$key/);
  });

  it("never throws when a runtime cannot be asked", async () => {
    const throwing = async (): Promise<ExecResult> => {
      throw new Error("exec exploded");
    };
    const failing = async (): Promise<ExecResult> => ({ exit_code: 1, stdout: record("catalog", CODEX_CATALOG), stderr: "" });
    assert.deepEqual(await discoverAgentModels(throwing, ["codex"]), {});
    assert.deepEqual(await discoverAgentModels(failing, ["codex"]), {});
    assert.deepEqual(await discoverAgentModels(throwing, []), {});
  });

  it("aborts a hung sweep at its deadline", async (t) => {
    // The fake has no child process handle; keep the unref'ed abort deadline live.
    const handle = setInterval(() => {}, 1_000);
    t.after(() => clearInterval(handle));
    let aborted = false;
    const hanging = async (_cmd: string, _args?: string[], options?: { signal?: AbortSignal }): Promise<ExecResult> =>
      await new Promise<ExecResult>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        }, { once: true });
      });
    assert.deepEqual(await discoverAgentModels(hanging, ["claude"], undefined, 5), {});
    assert.equal(aborted, true);
  });

  it("builds a sweep script that only probes the runtime it is for", () => {
    const script = buildModelDiscoveryScript("pi");
    assert.match(script, /pi --list-models/);
    assert.doesNotMatch(script, /codex|claude|kimi/);
  });
});

it("reports only available Antigravity variants and thinking-enabled Pi models", async () => {
  const efforts = {};
  const lines = "neon-low\tNeon (Low)\nneon-high\tNeon (High)\ncarbon-medium\tCarbon (Medium)\nother\tOther";
  const output = (text: string) => async () => ({ stdout: record("list", text), stderr: "", exit_code: 0 });
  await discoverAgentModels(output(lines), ["antigravity"], undefined, undefined, undefined, {}, efforts);
  const table = "provider model context max-out thinking images\nx a 1M 16K yes no\nx b 1M 16K no yes";
  await discoverAgentModels(output(table), ["pi"], undefined, undefined, undefined, {}, efforts);
  assert.deepEqual(efforts, {
    antigravity: { "neon-low": ["low", "high"], "neon-high": ["low", "high"], "carbon-medium": ["medium"], other: [] },
    pi: { "x/a": ["off", "minimal", "low", "medium", "high", "xhigh", "max"], "x/b": [] },
  });
});

it("checks CLI support for Claude levels and OpenCode variants", async () => {
  const efforts = {};
  const output = (stdout: string) => async () => ({ stdout, stderr: "", exit_code: 0 });
  const claude = record("help", "--effort <level>\n (low, medium, high)\n --other max") +
    record("settings", JSON.stringify({ availableModels: ["opus"] }));
  await discoverAgentModels(output(claude), ["claude"], undefined, undefined, undefined, {}, efforts);
  const list = record("list", "provider/id");
  for (const modern of [true, false]) {
    const help = record("help", modern ? "--standalone" : "--refresh");
    await discoverAgentModels(output(help + list), ["opencode"], undefined, undefined, undefined, {}, efforts);
    assert.deepEqual(efforts, {
      claude: { opus: ["low", "medium", "high"] },
      opencode: { "provider/id": modern ? ["low", "medium", "high"] : [] },
    });
  }
});
