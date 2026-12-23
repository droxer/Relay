# Relay system architecture

<p align="center">
  <img src="../assets/brand/relay-logo.svg" alt="Relay logo" width="360">
</p>

Relay coordinates work across Agents running on user and Cloud Computers. The
FastAPI control plane and PostgreSQL hold durable work state. The Daemon on a
Computer runs Agent Runtimes, manages their processes and workspaces, and
reports execution evidence. Relay advances the work from that evidence, the
saved collaboration policy, and any required user decisions.

Sections 1–4 describe the implementation baseline. Section 5 records approved
design requirements with implementation work remaining. See the
[code navigation guide](CODEX-NAVIGATION-GUIDE.md) for source ownership,
the [API reference](api.md) for public contracts, and
[ADR-028](adr/028-runtime-and-collaboration-boundaries.md) for the decision.

## 1. Control plane and execution plane

| Component | Responsibility |
| --- | --- |
| Web and Channels | Submit work and display Thread history, execution status, and decisions. The web calls the versioned API and tails Thread events over SSE. |
| FastAPI backend | Owns work authorization, routing, collaboration policy, Workflow progression, and command admission. It queues work for Daemons. |
| PostgreSQL | Stores authoritative Thread and Task events, other durable domain records, and the command and lease state. Snapshots and list summaries are projections. |
| Daemon | Polls for commands, enforces local capacity and workspace setup, supervises Agent Runtime processes, and reports output and exit evidence. |
| Agent Runtime | Runs an implementation such as Codex, Claude, Pi, OpenCode, Google Antigravity, or Grok Build on the selected Computer. Runtime-specific commands, native sessions, and output formats are handled by the TypeScript execution packages. |

The backend serves its versioned JSON API under `/api/v1`. Administration
uses `/api/v1/admin`, and the chat gateway uses `/api/v1/internal/chat`.
The public API calls the work record a Thread. The backend's internal model
uses Session. See [ADR-012](adr/012-canonical-web-and-api-urls.md).

```mermaid
sequenceDiagram
    actor User
    participant Backend as Relay backend
    participant DB as PostgreSQL
    participant Daemon as Daemon on the selected Computer
    participant Runtime as Agent Runtime

    User->>Backend: Send a message or start assigned work
    Backend->>DB: Record authorized work and stage the start command
    Daemon->>Backend: Poll for work
    Backend->>DB: Claim a published command with a lease
    Backend-->>Daemon: Assignment, command, and lease
    Daemon->>Runtime: Execute in the bound workspace
    Runtime-->>Daemon: Output and outcome
    Daemon->>Backend: Report output and exit evidence
    Backend->>DB: Record outcome and apply collaboration policy
    Backend-->>User: Stream Thread events and any decision request
```

Tasks and Automation occurrences can enter through the scheduler. A Workflow
can also start at an approval gate. In that case, the backend records the
Workflow Run and its waiting state before publishing any start command.

## 2. Placement, workspaces, and execution recovery

**Logical Agent**, **Agent Runtime**, **Placement**, and **Thread Runtime**
have separate lifecycles. A Logical Agent is the durable identity users assign
to work. Its active Placement binds it to a compatible Agent Runtime on a
stable Computer. A Thread saves that Computer as its Thread Runtime. Each
dispatch resolves the current eligible Daemon Node for that Computer and
records the Agent, Placement, and actual delivery target. Capacity is checked
for both the Computer and the selected Agent Runtime.
See the [domain glossary](../GLOSSARY.md) and [Agent guide](guides/agents.md).

A standalone conversation gets a Thread Workspace. An independent Task keeps
its Task Workspace across rounds. Runs of a standalone Automation share their
Task Workspace and each run has its own Artifacts Directory. Project work
uses the Project workspace. Independent Tasks that target the same Project directory can run
concurrently within User, Computer, and Agent Runtime limits. Express required
ordering as Task prerequisites.
See [ADR-017](adr/017-computer-bound-project-workspaces.md),
[ADR-018](adr/018-durable-task-workspace-bindings.md), and
[ADR-024](adr/024-task-prerequisites-and-project-plans.md).

The current Daemon Node can be replaced on the same Computer. Work awaiting
delivery waits for that Computer to become dispatchable. After delivery, loss
of contact alone leaves execution unconfirmed. The reservation is released
after reported exit, established non-execution, or recorded human
reconciliation. If a Daemon confirms it refused a start because the Computer
or Agent Runtime was at capacity, Relay queues the same assignment for a new
command. A Workflow step retains its attempt and any recorded approval.
If Relay has exit evidence but failed to save the outcome,
recovery can retry finalization of that result. These paths preserve the
distinction between command delivery, a live process, and accepted work.
See [ADR-010](adr/010-leased-agent-node-delivery.md) and the
[heartbeat and recovery guide](guides/node-heartbeats.md).

If a Computer is permanently lost, Relay retains the original Thread binding
and the history and results it already recorded. Starting a Thread on another
Computer creates new work. Recovering files held only on the original Computer,
including uncommitted changes, or restoring a provider-native session depends
on a separate recovery source.

The recovery panel can open a draft on another ready Computer with the source
Thread link and recorded goal. Review the original Thread's saved evidence and
restore any needed files before sending the draft. The selected Computer starts
a new standalone Thread with its own Agent and access choices.

For normal follow-up and explicit continuation, Relay can resume a supported
native session if the Logical Agent's latest run in the Thread has settled
and the Agent Runtime and Placement are compatible. If the runtime reports
a recognized session lookup failure before accepting input, Relay can start
a fresh session automatically. Once the runtime signals that it accepted
input, a failed invocation is reported to Relay for recovery.
The backend assembles context from Relay records for fresh execution. Handoff
passes the work and relevant context to the receiving Agent. Native subagents
operate inside the invoking Agent's assignment. See
[ADR-014](adr/014-agent-team-round-contracts.md) and
[ADR-015](adr/015-adaptive-agent-execution.md).

Deployment uses native Daemons on user Computers and Fly Machines for
production Cloud Computers. The managed Cloud Computer's machine provides the
execution boundary. BoxLite is the local development path for managed
Computers and supplies the isolated execution required by current parallel
Workflow steps. A native Daemon on a user's Computer inherits that OS
account's filesystem access. See the [deployment guide](guides/deployment.md).

## 3. Collaboration and Workflows

Relay has two ways to coordinate new work. Both use the leased Daemon command
path and both record what happened in the Thread.

| Mode | Who chooses the next work | Who checks the result |
| --- | --- | --- |
| Logical Agent with Direct Delegation | The assigned Agent can request a bounded contribution from another eligible Logical Agent owned by the same User. Relay checks the allowed targets, Computer, and any Project roster before dispatch. | The requesting Agent yields, receives the contribution, checks it, and completes the original work. Handoff transfers responsibility for the next turn to the receiving Agent. |
| Custom Workflow | The Workflow Run advances through its frozen steps, explicit Agents, acceptance criteria, and any approvals. A step can request user input. | Relay applies the configured result checks. Review steps can request bounded rework. The Thread owner answers questions, decides gates, and handles blocked runs. |

Custom Workflow steps keep their assigned Logical Agent and cannot start Relay
Direct Delegation. Workflow definitions can belong to a User and Computer, a
Project, or a Team. Project-owned Workflows can run independently. Selecting a
Team adds its membership requirements, and Team-owned Workflows require their
owning Team. Saved Predefined Workflows retain their original role-based
execution. See the [Workflow guide](guides/team-workflows.md) and
[ADR-025](adr/025-independent-project-workflows.md),
[ADR-026](adr/026-team-and-project-workflow-ownership.md), and
[ADR-027](adr/027-standalone-task-workflows.md).

A frozen Workflow Run preserves the definition and participants used for that
run. At each step admission, Relay checks live access, Agent eligibility,
Placement, capabilities, and capacity. Owner decisions bind to the current
Workflow Run, step, attempt, and revision. A Task's execution reservation
spans gates and retries, while each dispatched attempt has its own execution
and command identity. Process exit, step results, and acceptance are
recorded separately. See [ADR-020](adr/020-work-outcomes.md).

Parallel groups and independent reviews require a Computer advertising
parallel Workflow support in BoxLite. Each parallel step receives its own
copy of the captured Workspace. The next stage waits for all required results.
Sequential steps can update the shared Workspace. Later steps consume named
outputs and evidence, and a retry can preserve successful sibling results.
See the [parallel Workflow guide](guides/team-workflows.md#run-steps-in-parallel).

## 4. Tool access from Agent Runtimes

### 4.1 Implemented MCP boundaries

Relay currently exposes two distinct MCP tool surfaces. Both keep application
authority in the Python control plane while Agent Runtimes execute on Computers.

| Surface | Purpose | Backend boundary | Runtime access |
| --- | --- | --- | --- |
| Relay MCP | Manage standalone work, read Project records, create and manage Tasks by creator, and manage all Project work as the Lead | `backend/relay/mcp/`, `POST /api/v1/mcp` | Codex, Claude Code, OpenCode, and Pi through the local bridge or daemon run proxy |
| Service Connections | Call external services within explicitly selected work Grants; GitHub Issue and Gmail Inbox reads | `backend/relay/api/connections/tools.py`, `POST /api/v1/connection-tools` | Per-run stdio proxy for all six runtimes. Pi, OpenCode, Antigravity and Grok additionally require `connection-adapters` |

See [How Agent Runtimes use Connections](guides/connection-runtime-integration.md) for the dispatch sequence and adapter matrix.

These endpoints have separate catalogs, credentials and authorization rules.
A Relay MCP token grants access only to the Relay MCP surface. Service
Connections require their own work Grants.

### 4.2 Relay MCP ownership and request flow

The official MCP Python SDK serves stateless JSON Streamable HTTP inside the
existing FastAPI deployment. `app.py` starts and stops it with the backend
lifespan. Python owns the protocol, tool schemas, bearer authorization and
Task, Automation and Project operation dispatch; the backend calls application operations directly
without HTTP calls back into itself. Computers need no Python installation or
additional MCP service or port.

```text
Standalone local Agent Runtime
  -> Node stdio bridge (relay-mcp.ts / relay-mcp-http.ts)
  -> POST /api/v1/mcp with Computer- or owner-scoped MCP token

Relay-managed Agent Runtime (native or isolated)
  -> run transport -> daemon proxy (relay-mcp-managed.ts)
  -> exchange command/lease for MCP token held in daemon memory
  -> POST /api/v1/mcp with command-bound MCP token

Python MCP protocol -> resource/owner/Project authorization -> application operations
  -> scoped reads or authorized Task/Automation changes
  -> optional pending Task proposal -> owner reviews and applies in the web UI
```

The Node bridge handles newline stdio framing and HTTP forwarding, including
negotiated protocol metadata; it owns no second tool catalog. The older
`GET /api/v1/mcp/projects` and `POST /api/v1/mcp/projects/{id}/tools` routes are
compatibility adapters over the same Python authorization and operations.

Native managed runs keep one multiplexed connection from the stdio bridge to
the daemon's private run socket (`relay-mcp-native.ts`). A random per-run
capability authenticates each IPC frame; it grants no direct backend access.
The socket lives in a private temporary directory (a named pipe on Windows)
and closes with the run. Requests are never automatically replayed after a
disconnect, because a write may already have completed. Native MCP calls do
not spawn a helper process or wait for filesystem polling.

The workspace file helper remains available for VM mounts and explicit
workspace tool commands. It publishes complete response files with atomic
rename, tracks only active requests, and has no lifetime call-count limit.
Both stdio tool surfaces preserve split UTF-8 characters, hold at most eight
calls concurrently, order initialization, and propagate output backpressure
to input. EOF drains accepted calls before exit.

Project task pages filter by owner, Project, status and literal Unicode-folded
title in SQL before loading snapshots. Activity merges scalar event keys in
the database and hydrates only the selected page, with at most three batched
payload queries. Activity `sequence` identifies the source event-log position.
Exact totals still require database counts; bounded hydration is not a fixed
latency guarantee at arbitrary database sizes.

The catalog reflects the grant and the live Project roster. Project Agents see
Project read tools and Task create, update, and delete. The backend binds the
latter two to creation provenance. A Project Bot run can manage all Project
Tasks and stage Task proposals. Apply requires the owner's browser session
and normal domain validation. See the [tool catalog and capability rules](guides/project-manager.md#mcp-tools).

### 4.3 Credentials and transport guarantees

| Credential | Scope and lifetime | Storage and lifecycle |
| --- | --- | --- |
| Owner-issued MCP token | Read listed owned Projects, or read owned Projects and manage standalone work with an unrestricted grant. 90 days | Returned once, stored by the owner, and revocable |
| Standalone Computer MCP token | Standalone work on that Computer. 90 days | Private daemon credential file with renewal near or after expiry. Revoked or unknown tokens require explicit reconnection |
| Managed run MCP token | Admitted Project and member or Lead access from an explicit grant, or standalone work on its Computer. At most 24 hours | Daemon memory only. Authentication requires the command to remain dispatched and its run request active |

The database stores only token digests (`persistence/account/mcp_tokens.py`,
`persistence/tables/mcp.py`; migration `20261106_0115`). The daemon credential
authorizes token issuance. A separate run token authorizes Project tool calls. Managed processes receive
`RELAY_MCP_RUN_CONTEXT` transport metadata while the daemon retains the token.
Project runs without an explicit Project grant have no work tools. Project
runs stay within their workspace even when Project access is denied. Admitted
rounds keep their original scope, with live checks on roster and leadership.
Subsequent rounds resolve the new Lead.

Every hosted MCP request authenticates independently, including initialization
and notifications. Browser cookies alone confer no MCP authority. Grants remain
request-local, Origin policy is enforced, and responses use `no-store`.
Authenticated GET/DELETE return 405: this endpoint has no server event stream or
resumable session. Requests are bounded to 128 KiB and serialized tool results to
1 MiB. The local bridge refuses redirects and requires HTTPS except for loopback
HTTP. Errors hide credentials and internal exception details.

Native processes still share the owner's OS account; run-scoped tool requests do
not provide host filesystem isolation. Use a sandbox for that boundary.
See the [API contract](api.md#relay-mcp-bearer-token-api),
[runtime installation and token lifecycle](guides/project-manager.md#local-agent-runtimes),
and [Service Connections](guides/connections.md) for their separate Grant model.

## 5. Approved design requirements

- **Shared execution lifecycle.** Continue using the same durable command
  delivery for collaboration rounds and Workflow steps. Align any divergent
  admission, lease, cancellation, exit, and reservation rules below their
  separate progression policies. Preserve separate identities for Task
  reservations, the round or Workflow revision, and command deliveries.
- **Production parallel execution.** A production Cloud Computer needs
  equivalent snapshot isolation and output rules before it can advertise
  parallel Workflow support. The current capability requires BoxLite.

FastAPI, PostgreSQL, and the existing Daemon command protocol are the
orchestration baseline. Revisit an additional orchestration engine or a new
deployment dependency when a concrete requirement calls for it. See
[Daemon reliability and scaling](proposals/daemon-runtime-scaling.md) and the
[Agent-First Runtime proposal](proposals/agent-first-runtime-design.md) for
related rollout work.
