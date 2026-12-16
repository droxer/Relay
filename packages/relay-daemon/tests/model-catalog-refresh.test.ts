import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { buildModelDiscoveryScript, parseAgentModels } from "../src/agent-models.js";
import { localProcessExecStream } from "../src/local-runtime.js";
import { nativeModelDiscoveryScript } from "../src/native-discovery.js";
import { relayRun } from "../src/native-command.js";

for (const agent of ["opencode", "pi"] as const) {
  for (const mode of ["fresh", "modern", "offline", "legacy", "hung"] as const) {
    if (agent === "pi" && mode === "modern") continue;
    const fresh = mode === "fresh" || mode === "modern";
    const expected = [`openai/${fresh ? "new-model" : "cached-model"}`];
    const expectedCalls = agent === "pi"
      ? ["update --help", ...(mode === "legacy" ? [] : ["update --models"]), "--list-models"]
      : ["models --help", ...(mode === "legacy" ? ["models"]
        : mode === "modern" ? ["models --standalone"] : ["models --refresh", ...(fresh ? [] : ["models"])])];
    const table = (model: string) => agent === "pi"
      ? `provider  model  context\nopenai  ${model}  400K\n`
      : `openai/${model}\n`;

    it(`${agent} discovers ${mode} model catalogs through POSIX execution`, () => {
      const root = mkdtempSync(join(tmpdir(), "relay-model-refresh-"));
      try {
        symlinkSync(process.execPath, join(root, "node"));
        writeFileSync(join(root, agent), `#!/bin/sh
printf '%s\\n' "$*" >> "${root}/calls"
case "$*" in
  "models --help") echo '${mode === "modern" ? "--standalone" : mode === "legacy" ? "List models" : "--refresh"}' ;;
  "update --help") ${mode === "legacy" ? "echo 'update extensions'" : "echo '  --models  Refresh model catalogs only'"} ;;
  "update --models"|"models --refresh"|"models --standalone")
    ${mode === "modern" ? '[ "$*" = "models --standalone" ] || exit 2' : ""}
    ${fresh ? `touch "${root}/refreshed"` : mode === "hung" ? "exec /bin/sleep 30" : "exit 1"}
    ${agent === "opencode" ? `printf '%s' '${table("new-model")}'` : ""} ;;
  "--list-models"|"models")
    if [ -f "${root}/refreshed" ]; then printf '%s' '${table("new-model")}'; else printf '%s' '${table("cached-model")}'; fi ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
        const stdout = execFileSync("bash", ["-c", buildModelDiscoveryScript(agent)], {
          env: { PATH: `${root}:/usr/bin:/bin`, HOME: root }, encoding: "utf8", timeout: 9_000,
        });
        assert.deepEqual(parseAgentModels(agent, stdout), expected);
        assert.deepEqual(readFileSync(join(root, "calls"), "utf8").trim().split("\n"), expectedCalls);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it(`${agent} discovers ${mode} model catalogs through native execution`, async () => {
      const stub = `
let refreshed = false;
const calls = [];
const relayRun = async (argv, options) => {
  const args = argv.slice(1).join(' ');
  calls.push(args);
  if (args === 'models --help') return {code:0, stdout:${JSON.stringify(mode === "modern" ? "--standalone" : mode === "legacy" ? "List models" : "--refresh")}, stderr:''};
  if (args === 'update --help') return {code:0, stdout:${JSON.stringify(mode === "legacy" ? "update extensions" : "--models Refresh model catalogs only")}, stderr:''};
  if (args === 'update --models' || args === 'models --refresh' || args === 'models --standalone') {
    if (options.timeoutMs !== 5000) throw new Error('Refresh must leave time for cached model discovery');
    refreshed = ${fresh} && (${mode !== "modern"} || args === 'models --standalone');
    return {code:refreshed ? 0 : 1, stdout:refreshed ? ${JSON.stringify(agent === "opencode" ? table("new-model") : "Catalog refreshed")} : '', stderr:''};
  }
  if (args !== '--list-models' && args !== 'models') throw new Error('Unexpected command: ' + args);
  return {code:0, stdout:refreshed ? ${JSON.stringify(table("new-model"))} : ${JSON.stringify(table("cached-model"))}, stderr:''};
};
`;
      const result = await localProcessExecStream("relay-native", [stub + nativeModelDiscoveryScript(agent)
        + `\nconsole.log('calls\\t' + Buffer.from(JSON.stringify(calls)).toString('base64'));`]);
      assert.equal(result.exit_code, 0, result.stderr);
      assert.deepEqual(parseAgentModels(agent, result.stdout), expected);
      const encodedCalls = result.stdout.split("\n").find(line => line.startsWith("calls\t"))!.split("\t")[1];
      assert.deepEqual(JSON.parse(Buffer.from(encodedCalls, "base64").toString()), expectedCalls);
    });
  }
}

it("native model refresh commands stop at their own deadline", async () => {
  const started = Date.now();
  const result = await relayRun([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
    capture: true, allowFailure: true, timeoutMs: 150,
  });
  assert.notEqual(result.code, 0);
  assert.ok(Date.now() - started < 2_000, "refresh must leave time for a cached list");
});
