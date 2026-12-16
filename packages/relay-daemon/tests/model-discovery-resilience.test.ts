import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { AGENT_NAMES, type AgentName } from "relay-core";
import { buildModelDiscoveryScript, discoverAgentModels, parseAgentModels } from "../src/agent-models.js";
import { localProcessExecStream } from "../src/local-runtime.js";
import { nativeModelDiscoveryScript } from "../src/native-discovery.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "relay-model-resilience-"));
  symlinkSync(process.execPath, join(root, "node"));
  return root;
}

function posix(agent: AgentName, root: string, env: Record<string, string> = {}) {
  return execFileSync("bash", ["-c", buildModelDiscoveryScript(agent)], {
    env: { PATH: `${root}:/usr/bin:/bin`, HOME: root, ...env }, encoding: "utf8", timeout: 9_000,
  });
}

async function native(agent: AgentName, root: string, stub: string, env: Record<string, string> = {}) {
  const result = await localProcessExecStream("relay-native", [stub + nativeModelDiscoveryScript(agent)], {
    env: { HOME: root, CODEX_HOME: join(root, ".codex"), CLAUDE_CONFIG_DIR: root, OPENAI_BASE_URL: "https://api.openai.com/v1", ...env },
  });
  assert.equal(result.exit_code, 0, result.stderr);
  return result.stdout;
}

for (const failure of ["malformed", "hung"] as const) {
  it(`Codex falls back to its cache after a ${failure} catalog command`, () => {
    const root = fixture();
    try {
      mkdirSync(join(root, ".codex"));
      writeFileSync(join(root, ".codex", "models_cache.json"), JSON.stringify({ models: [{ slug: "cached-model" }] }));
      writeFileSync(join(root, "codex"), `#!/bin/sh\n${failure === "hung" ? "exec /bin/sleep 30" : "echo 'not JSON'"}\n`, { mode: 0o755 });
      assert.deepEqual(parseAgentModels("codex", posix("codex", root)), ["cached-model"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

it("native Codex validates catalog output before falling back to the cache", async () => {
  const root = fixture();
  try {
    mkdirSync(join(root, ".codex"));
    writeFileSync(join(root, ".codex", "models_cache.json"), JSON.stringify({ models: [{ slug: "cached-model" }] }));
    const output = await native("codex", root, `const relayRun = async () => ({code:0,stdout:'not JSON',stderr:''});\n`);
    assert.deepEqual(parseAgentModels("codex", output), ["cached-model"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("native Codex uses fresh JSON even when the CLI also writes diagnostics", async () => {
  const root = fixture();
  try {
    mkdirSync(join(root, ".codex"));
    writeFileSync(join(root, ".codex", "models_cache.json"), JSON.stringify({ models: [{ slug: "old-model" }] }));
    const output = await native("codex", root, `
const relayRun = async () => ({code:0,stdout:JSON.stringify({models:[{slug:'new-model'}]}),stderr:'Warning: aliases unavailable'});
`);
    assert.deepEqual(parseAgentModels("codex", output), ["new-model"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("Codex respects visibility and priority regardless of JSON field order", () => {
  const root = fixture();
  try {
    const catalog = { models: [
      { visibility: "hide", priority: 0, slug: "internal-model" },
      { priority: 2, visibility: "list", slug: "older-model", nested: { slug: "not-a-model" } },
      { priority: 1, visibility: "list", slug: "new-model" },
    ] };
    writeFileSync(join(root, "codex"), `#!/bin/sh\nprintf '%s' '${JSON.stringify(catalog)}'\n`, { mode: 0o755 });
    assert.deepEqual(parseAgentModels("codex", posix("codex", root)), ["new-model", "older-model"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const platform of ["posix", "native"] as const) {
  it(`${platform} Claude reads every provider page and retains the complete offline list`, async () => {
    const root = fixture();
    try {
      const first = { data: [{ id: "first-model" }], has_more: true, last_id: "cursor/one" };
      const last = { data: [{ id: "new-model" }], has_more: false };
      writeFileSync(join(root, "curl"), `#!/bin/sh
headers=$(cat)
case "$headers" in *'x-api-key: test-key'*) ;; *) exit 1;; esac
for url do :; done
case "$url" in
  *'after_id=cursor%2Fone') printf '%s' '${JSON.stringify(last)}';;
  *'/models?limit=1000') printf '%s' '${JSON.stringify(first)}';;
  *) exit 1;;
esac
`, { mode: 0o755 });
      const env = { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: "https://api.anthropic.com" };
      const output = platform === "posix" ? posix("claude", root, env) : await native("claude", root, `
const relayRun = async () => ({code:0,stdout:'',stderr:''});
globalThis.fetch = async url => ({ok:true,json:async () => url.includes('after_id=cursor%2Fone') ? ${JSON.stringify(last)} : ${JSON.stringify(first)}});
`, env);
      const memory = new Map();
      let stdout = output;
      const executor = async () => ({ exit_code: 0, stdout, stderr: "" });
      const expected = { claude: ["first-model", "new-model"] };
      assert.deepEqual(await discoverAgentModels(executor, ["claude"], undefined, undefined, memory), expected);
      stdout = "";
      assert.deepEqual(await discoverAgentModels(executor, ["claude"], undefined, undefined, memory), expected);
      assert.doesNotMatch(output, /test-key/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

it("switching custom endpoints cannot reuse another endpoint's remembered catalog", async () => {
  const saved = process.env.OPENAI_BASE_URL;
  const memory = new Map();
  try {
    process.env.OPENAI_BASE_URL = "https://first.test/v1";
    const api = `api\t${Buffer.from('{"data":[{"id":"first-only"}]}').toString("base64")}\n`;
    let stdout = api;
    const executor = async () => ({ exit_code: 0, stdout, stderr: "" });
    assert.deepEqual(await discoverAgentModels(executor, ["codex"], undefined, undefined, memory), { codex: ["first-only"] });
    process.env.OPENAI_BASE_URL = "https://second.test/v1";
    stdout = "";
    assert.deepEqual(await discoverAgentModels(executor, ["codex"], undefined, undefined, memory), {});
  } finally {
    if (saved === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = saved;
  }
});

for (const platform of ["posix", "native"] as const) {
  it(`${platform} rejects incomplete provider pages without replacing a complete remembered catalog`, async () => {
    const root = fixture();
    try {
      const page = { data: [{ id: "partial-model" }], has_more: true, last_id: "cursor" };
      writeFileSync(join(root, "curl"), `#!/bin/sh
cat >/dev/null
for url do :; done
case "$url" in *after_id*) exit 1;; *) printf '%s' '${JSON.stringify(page)}';; esac
`, { mode: 0o755 });
      const env = { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: "https://api.anthropic.com" };
      const incomplete = platform === "posix" ? posix("claude", root, env) : await native("claude", root, `
const relayRun = async () => ({code:0,stdout:'',stderr:''});
globalThis.fetch = async url => ({ok:!url.includes('after_id'),json:async () => (${JSON.stringify(page)})});
`, env);
      assert.deepEqual(parseAgentModels("claude", incomplete), []);
      const memory = new Map();
      let stdout = `api\t${Buffer.from('{"data":[{"id":"complete-model"}]}').toString("base64")}\n`;
      const executor = async () => ({ exit_code: 0, stdout, stderr: "" });
      const first = await discoverAgentModels(executor, ["claude"], undefined, undefined, memory);
      stdout = incomplete;
      assert.deepEqual(await discoverAgentModels(executor, ["claude"], undefined, undefined, memory), first);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

it("an authoritative empty custom catalog clears previously remembered models", async () => {
  const previous = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_BASE_URL = "https://custom.test/v1";
  try {
    const memory = new Map();
    let models = [{ id: "removed-model" }];
    const executor = async () => ({ exit_code: 0, stdout: `api\t${Buffer.from(JSON.stringify({ data: models })).toString("base64")}\n`, stderr: "" });
    assert.deepEqual(await discoverAgentModels(executor, ["codex"], undefined, undefined, memory), { codex: ["removed-model"] });
    models = [];
    assert.deepEqual(await discoverAgentModels(executor, ["codex"], undefined, undefined, memory), {});
  } finally {
    if (previous === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previous;
  }
});

for (const agent of AGENT_NAMES) {
  it(`${agent} replaces removed models with freshly reported choices on each sweep`, async () => {
    const saved = process.env;
    process.env = { ...saved, ANTHROPIC_BASE_URL: "https://api.anthropic.com", OPENAI_BASE_URL: "https://api.openai.com/v1" };
    try {
      let model = "old-model";
      const outputs: Record<AgentName, () => [string, string]> = {
        claude: () => ["api", JSON.stringify({ data: [{ id: model }] })],
        codex: () => ["catalog", `"slug":"${model}"\n"visibility":"list"`],
        pi: () => ["list", `provider model context\nprovider ${model} 100K`],
        opencode: () => ["list", `provider/${model}\n`],
        antigravity: () => ["list", `${model}\tModel label\n`],
        grok: () => ["list", `Available models:\n * ${model}\n`],
      };
      const executor = async () => {
        const [source, text] = outputs[agent]();
        return { exit_code: 0, stdout: `${source}\t${Buffer.from(text).toString("base64")}\n`, stderr: "" };
      };
      const memory = new Map();
      const qualified = agent === "pi" || agent === "opencode";
      assert.deepEqual(await discoverAgentModels(executor, [agent], undefined, undefined, memory), {
        [agent]: [qualified ? "provider/old-model" : "old-model"],
      });
      model = "new-model";
      assert.deepEqual(await discoverAgentModels(executor, [agent], undefined, undefined, memory), {
        [agent]: [qualified ? "provider/new-model" : "new-model"],
      });
    } finally { process.env = saved; }
  });
}

for (const platform of ["posix", "native"] as const) {
  it(`${platform} custom Codex queries its endpoint without running a vendor probe`, async () => {
    const root = fixture();
    try {
      const env = { OPENAI_BASE_URL: "https://custom.test/v1", OPENAI_API_KEY: "test-key" };
      writeFileSync(join(root, "codex"), `#!/bin/sh\ntouch '${root}/vendor-probed'\nexit 99\n`, { mode: 0o755 });
      writeFileSync(join(root, "curl"), `#!/bin/sh\ncat >/dev/null\nprintf '%s' '{"data":[{"id":"endpoint-model"}]}'\n`, { mode: 0o755 });
      const output = platform === "posix" ? posix("codex", root, env) : await native("codex", root, `
const relayRun = async () => { process.exitCode = 99; throw Error('Vendor probe must be skipped'); };
globalThis.fetch = async () => ({ok:true,json:async () => ({data:[{id:'endpoint-model'}]})});
`, env);
      assert.deepEqual(parseAgentModels("codex", output, undefined, { customEndpoint: true }), ["endpoint-model"]);
      assert.equal(existsSync(join(root, "vendor-probed")), false);
      assert.doesNotMatch(output, /test-key/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

for (const agent of ["antigravity", "grok"] as const) {
  for (const platform of ["posix", "native"] as const) {
    it(`${platform} ${agent} asks its CLI again and accepts newly available models`, async () => {
      const root = fixture();
      try {
        const command = agent === "antigravity" ? "agy" : "grok";
        const file = join(root, "models");
        writeFileSync(join(root, command), `#!/bin/sh\n[ "$*" = models ] || exit 1\ncat '${file}'\n`, { mode: 0o755 });
        const stub = `const relayRun = async argv => {
          if (argv.join(' ') !== '${command} models') throw Error('Expected a fresh model query');
          return {code:0,stdout:(await import('node:fs')).readFileSync(${JSON.stringify(file)},'utf8'),stderr:''};
        };\n`;
        for (const model of ["old-model", "new-model"]) {
          writeFileSync(file, agent === "antigravity" ? `${model}\tModel label\n` : `Available models:\n * ${model}\n`);
          const output = platform === "posix" ? posix(agent, root) : await native(agent, root, stub);
          assert.deepEqual(parseAgentModels(agent, output), [model]);
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
}
