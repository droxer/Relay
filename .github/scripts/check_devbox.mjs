// Read CLI help in the built devbox as its unprivileged user. Never send a prompt.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

function check(command, required) {
  const [cli, ...args] = command.split(" ");
  const help = execFileSync(cli, [...args, "--help"], { encoding: "utf8", timeout: 30_000 });
  const options = new Set(help.match(/--[a-z][a-z0-9-]*/g));
  for (const option of required) {
    assert.ok(options.has(option), command + " missing " + option);
  }
  console.log(command, "OK");
  return help;
}

check("claude", ["--print", "--model", "--resume", "--effort", "--permission-mode",
  "--add-dir", "--verbose", "--output-format", "--include-partial-messages"]);
for (const command of ["codex exec", "codex exec resume"]) {
  check(command, ["--json", "--model", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"]);
}
const pi = check("pi", ["--no-session", "--model", "--thinking", "--extension", "--no-skills", "--skill"]);
assert.match(pi, /(?:^|\s)(?:--mode|--print-streaming|-P|-p)(?:[=,\s]|$)/m, "Pi has no supported output mode");
