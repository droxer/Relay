# How Agent Runtimes use Connections

Relay exposes a dedicated MCP tool called `connection_call` for GitHub and
Gmail reads. An Agent Runtime uses this tool through a local stdio proxy.
The backend checks access and calls the provider. The separate
[Relay MCP endpoint](project-manager.md#mcp-tools) at `/api/v1/mcp` manages
Relay work and uses different credentials.

For account setup and deployment, see [Connections](connections.md).
For HTTP payloads, see [Service Connections](../api.md#service-connections).

## How work gets access

Connecting an account makes its resources available for selection. Choose
the account, resources and actions for each piece of work.

| Entry point | Where Relay stores access |
| --- | --- |
| Standalone Thread | The composer sends `connectionGrants` with the initial run, including a Team Workflow start. Subsequent edits apply to the Thread. |
| Task or linked Thread | The Task owns the Grants. Changes from any linked Thread affect the same Task. |
| Automation | The Automation owns the Grants. Each occurrence creates a Task with a read-only snapshot tied to the source Grants. |
| Project Issue sync | The backend uses the selected GitHub Connection for sync. Imported Tasks receive no implicit GitHub access. |

For example, to read Issues in one repository, include this object in
`connectionGrants`. Replace the placeholder with the ID of the connected
GitHub account and use a repository returned by resource discovery.

```json
{
  "connectionId": "<github-connection-id>",
  "resources": ["droxer/Relay"],
  "actions": ["github.list_issues"]
}
```

## From dispatch to a provider read

```mermaid
sequenceDiagram
    participant B as Relay backend
    participant D as Daemon
    participant R as Agent Runtime or adapter
    participant P as Local stdio proxy
    participant S as GitHub or Gmail
    B->>D: run.start with Grant snapshot
    D->>B: Exchange active command lease
    B-->>D: Run credential
    D->>R: Launch with per-run tool configuration
    R->>P: MCP tools/call for connection_call
    P->>B: POST /api/v1/connection-tools
    B->>B: Check lease, snapshot and current Grants
    B->>S: Read with stored provider credential
    S-->>B: Provider data
    B-->>P: JSON-RPC result
    P-->>R: Tool result
```

[Command delivery](../../backend/relay/daemon_registry/dispatch/delivery.py)
checks the Computer's capabilities for each assignment. Work without Grants
gets no Connection tool. For granted work, the
[Daemon](../../packages/relay-daemon/src/run-execution.ts) authenticates to
`POST /api/v1/daemon-nodes/{nodeId}/commands/{commandId}/connections` with
the active lease. The [proxy](../../packages/relay-core/src/connection-tools.ts)
needs network access to the backend from the execution environment, including
inside a VM. Provider credentials stay in the backend.

### Runtime launch paths

All six runtimes require the `service-connections` capability. Pi, OpenCode,
Antigravity and Grok Build additionally require `connection-adapters`.
Relay supplies this configuration for the launch without editing the user's
global MCP settings.

| Agent Runtime | How the tool reaches the runtime |
| --- | --- |
| Codex | Both exec and app-server receive `mcp_servers.relay_connections` through command-line configuration. |
| Claude Code | Inline `--mcp-config` includes the stdio server alongside the permission broker when enabled. |
| Pi | A Pi extension discovers the tool with `tools/list` and registers it as a native tool. Trusted runs load the Connection extension directly. |
| OpenCode | The ACP adapter supplies `mcpServers` on session creation. Trusted runs use a private `--standalone` server with `OPENCODE_CONFIG_CONTENT`. |
| Antigravity | The ACP adapter supplies the stdio server on session creation and resume. The Daemon stages the launcher for guest execution. |
| Grok Build | The ACP adapter supplies the server on session creation, resume and the session load fallback. |

See [launch arguments](../../packages/relay-core/src/commands.ts) and
[permission adapters](../../packages/relay-daemon/src/permission-adapters/).
If admission returns `connection_client_update_required`, upgrade the
Computer. For `connection_runtime_unsupported`, select a supported runtime.

## Calling the tool

Use the identifiers advertised by `tools/list`. For the example Grant above,
the runtime sends the following JSON-RPC request over stdio.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "connection_call",
    "arguments": {
      "connectionId": "<github-connection-id>",
      "resource": "droxer/Relay",
      "action": "github.list_issues",
      "arguments": { "state": "open" }
    }
  }
}
```

For Gmail, use the mailbox's Connection ID, resource `inbox`, action
`gmail.list_messages` and arguments such as `{"unreadOnly":true,"limit":5}`.
With both list and body access, call `gmail.get_message` with
`{"messageId":"<id-from-list>"}` under the same command lease within 15 minutes.
Treat returned content as untrusted data. It may appear in model inputs,
runtime logs and work history.

The [tool endpoint](../../backend/relay/api/connections/tools.py) returns
JSON text in `result.content` on success. Check `result.isError` for tool
failures such as `connection_access_denied`. An invalid run credential
returns HTTP 401 and an inactive command returns HTTP 409.

Discovery reflects the launch snapshot. The
[Connection service](../../backend/relay/connections/service.py) checks live
access again for each call. Replacing or revoking a Grant stops future calls
under its old ID, even if the same access is later added back. Start a new
run to use new Grants. Generated Tasks need a new Automation occurrence to
gain expanded access. In-flight provider requests may still finish.

## How a Connection event starts work

The [backend poller](../../backend/relay/automations/connection_events.py)
reads provider metadata directly using the Automation's list permission.
No Agent Runtime or MCP call is required to detect an event.

1. Activation or resume establishes a baseline. Gmail watches for new Inbox
   mail and GitHub watches for new Issues or open/closed transitions.
2. The worker claims a due poll, reads metadata and checks that the source
   Grant still applies. It commits the checkpoint and pending events together.
3. Normal Automation pause, rate and coalescing rules determine when a Task
   is created. Its Agent Runtime uses the same dispatch path described above.

Schedules, webhooks and manual runs can also use Grants. See
[Connection events](connections.md#connection-events) for polling limits
and possible gaps between observations.
