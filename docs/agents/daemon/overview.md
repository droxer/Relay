# Daemon runtime and releases

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| Daemon command execution | `packages/relay-daemon/src/run-supervisor.ts`, `run-execution.ts` | `index.ts` wiring/recovery, `backend-transport.ts`, `background-task.ts`, `guest-pool.ts`, daemon tests |
| Local agent execution and configuration | `packages/relay-daemon/src/local-runtime.ts`, `runtime-profile.ts` | `process-supervisor.ts`, `agent-inventory.ts`, installer/doctor tests |
| CLI argv and prompt construction | `packages/relay-core/src/commands.ts`, `prompts.ts` | renderers, handoff tests, daemon execution |

## Release checklist

- Increment `packages/relay-daemon/package.json` and the matching workspace
  version in `package-lock.json` together. Include fixes and refactors.
- CI checks all `relay-core/src` and `relay-daemon/src` changes, package and
  compiler configuration, the installer build and its bundled dependencies.
  See [the release check](../../../.github/scripts/daemon_release.py) for exact inputs.
- For committed changes run
  `PYTHONPATH=backend python3 .github/scripts/daemon_release.py BASE HEAD`
  with the actual base revision. For uncommitted work inspect the diff separately.
- Follow [local release instructions](../../local-development.md) to build the
  installer. Protocol compatibility and required capabilities are independent
  of the package release. Report the old and new versions at handoff.

## Runtime and shared code

- **`relay-daemon`** — Execution plane. The daemon service that connects
  agents to the backend.
  - `index.ts` — Daemon loop: registers with the backend, polls for commands,
    runs agent CLIs, posts `run.output`/`run.completed`/`run.failed`/`run.cancelled`
    events back. Survives backend restarts by retrying with backoff and
    re-registering when a poll is rejected. Sandbox modes: `boxlite`
    (managed/default; the daemon boots BoxLite guests lazily — one per
    concurrently running workspace, up to its run capacity
    (`RELAY_DAEMON_MAX_CONCURRENT_RUNS`, default 5), each mounting only that
    workspace — and runs agents inside them; `guest-pool.ts` owns that
    lifecycle) or `none` (manual/local; agents run as processes in the
    daemon's current host environment, using that user's existing agent home
    by default). The host environment may be a user workstation or an
    already-isolated agent box. A Windows computer runs in `none` mode only:
    host commands use native Node execution (`native-command.ts`), with no Relay
    dependency on Git Bash or WSL, and the
    installer registers a Task Scheduler logon task (`windows-service.ts`,
    `windows-service-host.ts`) in place of a LaunchAgent or systemd unit.

- **`relay-core`** — Shared protocol, pure helpers, and agent execution units
  (`index.ts` re-exports them). `state.ts` (agent state, `AgentName`),
  `agents.ts` (`AGENT_REGISTRY` — the per-agent definition table),
  `commands.ts`/`prompts.ts` (agent CLI argv + prompt text), `nodes.ts`
  (registry-driven `runAgentNode` execution unit; each agent CLI runs in
  BoxLite through `execStream`), `renderers.ts` (streaming JSONL → terminal
  text), `token-usage.ts` (`TokenUsage` type and `normalizeTokenUsage` —
  normalizes input/output/cache counts from any agent CLI output format),
  `guest.ts`/`env.ts` (guest auth provisioning, env/`REPO_ROOT`),
  `daemon-node-protocol.ts` (backend ⇄ daemon command/event types),
  `daemon-node-token.ts` (per-user token file under the daemon's private
  state directory, `~/.relay/daemon-nodes/<sandboxId>/credentials/<user>.token`,
  migrated automatically from the legacy `<workspace>/.relay/daemon-nodes/<user>.token`
  location), `format.ts` (ANSI helpers).

- Daemon runtime readiness check deadline:
  `RELAY_DAEMON_AGENT_PREFLIGHT_TIMEOUT_MS` (default `60000`) — a check that
  outlives it reports the runtime `unresponsive` instead of holding up
  registration.
- Antigravity ACP session setup has a 30-second deadline. Once the prompt is
  sent, the first prompt update, permission request or terminal result has a
  separate 5-minute deadline. `RELAY_ANTIGRAVITY_FIRST_UPDATE_TIMEOUT_MS` in the
  adapter's environment overrides that deadline (default `300000`; positive
  integers up to `2147483647`; invalid values use the default). After the first
  response, the startup timer is cleared. Cancellation remains available
  throughout setup and execution.
- Daemon permission prompt deadline: `RELAY_DAEMON_PERMISSION_TIMEOUT_MS`
  (default `1800000`, 30 minutes; `0` waits forever) — a prompt nobody
  answers in time is withdrawn and the tool use denied, so a run never
  blocks a computer indefinitely.
- Daemon output drain deadline: `RELAY_DAEMON_OUTPUT_DRAIN_TIMEOUT_MS`
  (default `60000`) — how long a finished run waits for its streamed output
  to reach the backend before it reports its outcome anyway (flagged
  `outputTruncated`); undelivered output stays in the durable outbox and is
  replayed late. An event post the backend keeps failing logs
  `event post failed; retrying` with its status and attempt count, at most
  every 30 s. The backend answers a transient database fault 503 and any
  other ingest failure 500; the daemon retries both.

- Daemon terminal echo of rendered agent output:
  `RELAY_DAEMON_ECHO_AGENT_OUTPUT` (default on). The supervisor sets it to `0`
  for every daemon it launches so supervisor logs stay lifecycle-only; output
  still streams to the backend and the daemon's JSONL run logs.

- `execStream()` should stream stdout/stderr while also collecting output for
  routing and logs.
- Claude uses `--output-format stream-json`; render JSONL through
  `JsonLineRenderer` instead of printing raw JSON.
  Normal Claude runs set `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` by default.
  Set it to `0` in the daemon environment to opt out. Claude's
  [print mode](https://code.claude.com/docs/en/agent-teams) runs named agents
  as ordinary subagents. The daemon projects Agent and legacy Task calls
  into the same `run.collaboration` events as Codex.
- Codex uses `exec --json`; render JSONL through `JsonLineRenderer` instead of
  printing raw JSON.
- Keep terminal output readable: section headers, status labels, aligned startup
  fields, and no raw JSON events.

- **Pi CLI version skew.** Pi versions differ — use `-P` only when `pi --help` advertises `-P`/`--print-streaming`, otherwise `-p`. `commands.ts` already handles this; keep both paths working.

- **Token usage flows through `normalizeTokenUsage`.** All agent CLI output formats (Claude, Codex, Pi, OpenCode) must be normalized through `normalizeTokenUsage` in `relay-core/src/token-usage.ts` before storing on the session. Cache is split into `cacheRead` and `cacheWrite` (`cache` stays their sum; a legacy record's combined `cache` counts as reads — `splitCache`). Every headline — the thread turn badge and the dashboard KPI/bars — shows `freshTokens` (input + output + cache writes), never `total`, because cache reads dominate a long run while costing a tenth of input. The backend stores per-session totals and a per-run ledger (`session_run_token_usage`) that also holds a zero `reported = false` row for a run that *completed* without counts, so the dashboard (`GET /api/v1/admin/dashboard/tokens?tz=<IANA>`, days bucketed in the viewer's zone) names unmeasured runtimes from data rather than a hardcoded list. Cancelled and failed runs carry whatever usage the process reported.
  Optional run-level `tokenUsage.costUsd` is a runtime estimate unless
  `costFromProvider` is true. Keep only complete run prices. Claude's
  `total_cost_usd` is cumulative across live turns and can include earlier
  spend on resume, so use the final result on fresh invocations only.
  Claude results replace main-loop snapshots only; retain deduplicated subagent
  messages and merge partial stream usage by message id. OpenCode's separate
  reasoning count belongs in output. The Codex adapter flushes its last known
  usage on cancellation or process exit as well as on terminal turn events.

- **A runtime's status says why it cannot take work.** The daemon's readiness check reports each executor as `ready`, `failed` (installed but could not connect — not signed in, bad key, provider unreachable), `unavailable` (not installed: `AgentNotInstalledError`), or `unresponsive` (the check outlived its deadline: `AgentUnresponsiveError`, `runBoundedPreflight` in `relay-daemon/src/agent-preflight.ts`); a node record reads `unknown` for a runtime that never reported. The vocabulary is `DaemonAgentHealthStatus` in relay-core, mirrored by `backend/relay/core/runtime_status.py` (which also words the `executor_not_ready` reason), and rendered by `runtimeStatusLabel` / `agentStatusTone` (`web/src/lib/adminHelpers.ts`): not installed is a fact about the computer, so it stays neutral and hides opt-in Pi; only `failed` is red. A stopped computer is never a runtime status — liveness is derived on read, and the web says Offline over a dark computer's last `ready` or `unresponsive`. Only `ready` dispatches.
- **`ensureAgentReady` is silent on success.** Preflight failures throw; do not re-add success narration.
- **Never print raw JSONL.** Rendering is block-based: one `●` marker per agent turn, `○` + dim italic for thinking/reasoning, `⏺` for tool/command lines.
