# Connections

Connections let a User authenticate an external service and explicitly select
the resources and actions a Thread, Task, or Automation may use. Open
**Resources → Connections**, connect a service, and choose it in a Thread or Task
chat input’s **+** menu, or in a Task or Automation’s **Connections** section.
Multiple external accounts are supported.

See [How Agent Runtimes use Connections](connection-runtime-integration.md) for the MCP request flow, runtime adapters and event polling.

| Service | Actions | Resources |
| --- | --- | --- |
| GitHub | Read up to 50 issues per call; optional open/closed/all filter | Selected repositories |
| Gmail | List messages and optionally read message bodies | Inbox of a personal Gmail or Google Workspace mailbox |

When connecting Gmail in Settings, **List messages** includes sender, subject,
received time, and unread status. **Read message bodies** is enabled by default
for new connections to allow plain-text access; turn it off for listing only.
Selecting this mailbox in a Thread, Task, or Automation
applies those permissions to its Inbox. For older connections, new work
defaults to listing only. Use **Actions → Reconnect** to set or change the
mailbox permissions; reconnecting preserves the previous choice. Disabling body
access blocks body reads even on existing runs. Enabling it does not expand
list-only Grants.

To update an existing Task or Automation after enabling body access on the
mailbox, open its **Connections**, select **Read message bodies**, and save.
New permissions apply to new runs. An Automation-generated Task keeps
the access it inherited when it was created: update the source Automation's
**Connections**, then run it again to create a new Task with body access.

Mail data returned to an Agent is visible to its runtime and model provider
and can appear in work history or runtime session logs. The email tools support
read-only Inbox access. Sending, replying and attachments remain unavailable.

Agents receive a per-run tool through Codex, Claude, Pi, OpenCode, Google
Antigravity or Grok Build. Computers must advertise `service-connections`.
Pi, OpenCode, Antigravity and Grok also require `connection-adapters`. Pi loads
an extension, ACP sessions receive a stdio server and trusted OpenCode runs
use a private server (requires `--standalone`). Upgrade the Computer before
selecting work that requires the new adapters. The tool process must be able to reach the
backend URL; a VM cannot reach a host-only loopback backend by using its own
loopback address. Use an HTTPS backend reachable from the Computer/VM.

This is separate from [Relay MCP](project-manager.md#mcp-tools), which
reads Relay Project records and stages Task proposals at `/api/v1/mcp`.
Connections expose `connection_call` at `/api/v1/connection-tools` using their
own run credentials and work Grants. A Relay MCP token does not authorize this
endpoint. See the [architecture](../system-architecture.md#41-implemented-mcp-boundaries)
for the two tool boundaries.

Provider credentials stay encrypted in the backend database. Neither the
browser nor the Computer receives them. A Computer exchanges its active command
lease for a bounded run credential. Every service call checks the current
command lease, its original Grant snapshot, and current non-revoked access.
Removing access or disconnecting stops subsequent calls; already-issued
external requests cannot be recalled.

## Connection events

In an Automation, choose **Connection**, select a connected account
under **Connections**, then choose the event and resource.
An Inbox can watch for new mail with an optional exact sender address. A
repository can watch for new Issues or changes between open and closed, with
an optional exact label. Pull requests are excluded. The first check after
activation or resume establishes a baseline. Mail summaries include sender,
subject and time, so these can appear in the generated Task and Agent history.

The scheduler worker checks due Connections in batches of four every 15 seconds.
A successful check schedules the next one after a minute. Inbox pages carry
up to 25 messages and a continuation keeps the original time window. GitHub
compares the 50 most recently updated records. Changes outside that window or
between polls can be missed. The normal pending-event, rate-limit and pause
rules apply. No separate provider webhook registration is needed.

Edit a saved Connection Automation to see whether polling has established its
baseline, the time and counts from its last successful check, any recent poll
failure, and whether a matching event is pending. The latest linked run can
also represent coalesced events. **Test the filter with a sample** checks an exact
sender or label without contacting the provider or creating an occurrence.

Open **Resources → Connections → Actions → Manage access** to see work titles,
granted resources and actions, and the last recorded call for each Grant.
Removing access pauses an active Automation that requires it for its trigger.
Restore the Grant or change the trigger before resuming. Generated Tasks keep
a read-only snapshot, and their source Automation controls continued use.

## Deployment setup

### Backend variables

For Railway, set the variables in `deploy/config.env` (or `deploy/.env` if present)
or in **Production → relay-backend → Variables**. Both `config` and `up` apply the local
OAuth settings, preserve the existing backend encryption key and make
`relay-worker` reference the backend variables. For a manual deployment with a separate worker, give it the same
values through service variable references. Store the OAuth credentials and
encryption key on the backend and worker. [Railway deployment](../../deploy/README.md#railway-service-configuration).

Reuse the existing `RELAY_CONNECTIONS_ENCRYPTION_KEY` if GitHub Connections are
already configured. For a fresh installation, generate a Fernet key once and
save it in your secret manager. Changing it without migrating the encrypted
records requires Users to reconnect.

```bash
uv run --project backend python -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'
```

The example uses Relay's production API origin, `https://api.get-relay.cc`.
For a different deployment, use its public HTTPS API origin and register the
exact same URL with the provider. HTTP is accepted only for localhost
development. Exclude OAuth callback query strings from proxy access logs as
they contain short-lived authorization codes.

```dotenv
RELAY_CONNECTIONS_ENCRYPTION_KEY=<existing-or-new-Fernet-key>

RELAY_CONNECTIONS_GMAIL_CLIENT_ID=<Google-OAuth-client-ID>
RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET=<Google-OAuth-client-secret>
RELAY_CONNECTIONS_GMAIL_CALLBACK_URL=https://api.get-relay.cc/api/v1/connections/callback/gmail
```

Set all three variables for each provider you enable. Leave that provider's
three variables unset when deferring its launch. It will appear unavailable in
Settings. An incomplete or invalid configuration fails startup.

### OAuth app registration

Use a GitHub **OAuth App** for the new provider-neutral flow. It requests
`read:user repo offline_access`; GitHub's repository consent is broader than
Relay's exposed tools. Agent tools can only read Issues on selected repositories.
[GitHub Issue Sync](github-connection.md#github-issue-sync) lets a Project owner
enable read-only polling of one repository. Set `RELAY_CONNECTIONS_GITHUB_CLIENT_ID`,
`RELAY_CONNECTIONS_GITHUB_CLIENT_SECRET`, and
`RELAY_CONNECTIONS_GITHUB_CALLBACK_URL`. Register the public API origin plus
`/api/v1/connections/callback/github` as the callback. This is separate from the
older Account GitHub App installation flow and uses its own credentials.
[GitHub OAuth App authorization](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps).

For **Gmail**, enable the Gmail API in Google Cloud. Configure the consent screen
in Google Auth Platform, choose **External** for personal Gmail accounts, and
add `https://www.googleapis.com/auth/gmail.readonly` under **Data Access**.
Create a **Web application** OAuth client with the Gmail callback as an
authorized redirect URI. Relay also requests `openid email` and offline access.
[Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes).

An External app in **Testing** can authorize listed test Users. Refresh tokens
issued for the Gmail scope in this mode expire after seven days. Before public
enablement, complete Google's restricted-scope verification and required server
security assessment. Review transfers of Gmail data to Agent runtimes and model
providers under Google's Limited Use requirements.
[Google token expiration](https://developers.google.com/identity/protocols/oauth2#expiration),
[Restricted scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification),
[Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy).

### Release and smoke test

Publish the release from the configured GitHub branch, normally `main`.
The Railway pre-deploy command runs the database migrations. For a manual
installation, run `make backend-migrate` before starting the new backend.
Revision `20261214_0148` adds Grant activity and polling checkpoints.
On an existing deployment, apply settings to the running
commits and wait for the services to become healthy. For a new installation use `deploy/deploy.sh up`.

```bash
deploy/deploy.sh config
```

To test Gmail, connect a real mailbox in **Resources → Connections**.
Create a Task or Automation with that mailbox's Inbox selected, grant **List
messages** and **Read message bodies**, and ask a Codex or Claude Agent to read
one message. Use a Computer that advertises `service-connections`. For an
Automation, verify it can run again after the provider access token expires.
Disconnect the mailbox and verify that subsequent reads are denied and any
dependent active Automations pause.

## Work and recovery

- New Tasks and Automations save Grants in the same database transaction as
  the work. New Threads created through the API save their Grants before
  daemon delivery.
- A Thread uses the Grants of the Task currently executing. Follow-ups use
  the originating Task while it remains linked and live. If that Task is
  removed, other linked Tasks do not automatically supply access. Older direct
  Thread Grants can still be revoked through **Manage access**.
- An Automation occurrence receives
  an immutable access snapshot when its Task is created; its access cannot be
  expanded through Task editing. Removing access from its Automation also
  removes that access from existing snapshots.
- Changing a Grant's resources or actions replaces that Grant. Existing runs
  lose the previous Grant, and adding the permission back cannot restore it to
  those runs. An unchanged Grant keeps its identity. Generated Tasks referring
  to a replaced Automation Grant require a new Automation occurrence to use
  the new access. Submitted Grant IDs and revisions are checked for stale edits.
- Schedules, Relay events, Connection events, generic webhooks and Run now
  can all use Connections.
- Unavailable required access pauses an Automation before another occurrence is
  created. Reconnect the same external identity, then explicitly Resume. Resume
  checks access and uses the existing schedule cutoff instead of replaying
  missed runs.
- Disconnect invalidates future calls and pauses active dependent Automations.
  Work history remains. User deletion retires credentials and pending
  authorizations in the deletion transaction. Local disconnect does not revoke
  the provider's application installation; remove it in provider settings when
  that is desired.
- A failed write is never retried automatically. If the response is lost after
  a provider may have accepted it, inspect the external resource before retrying.

Project Issue sync needs a selected GitHub Connection, including for public
repositories. Only the backend uses the credential. The resulting Tasks
receive no GitHub access.
The legacy `/account/github` API remains disabled except for credential cleanup.

## API

All browser endpoints require the signed-in owning User. An admin does not gain
access to another User's Connections. OAuth callbacks additionally require the
initiating session and a single-use, ten-minute authorization state.

| Endpoint under `/api/v1` | Purpose |
| --- | --- |
| `GET /connection-providers` | Deployment availability and supported actions |
| `GET /connections` | Redacted identities and connection state |
| `POST /connections/authorizations` | Begin authentication or reconnect |
| `GET /connections/callback/{provider}` | Complete provider authorization |
| `GET /connections/{id}/resources?cursor=…` | Paginated provider resources |
| `GET /connections/{id}/usage` | Work referencing the Connection |
| `DELETE /connections/{id}` | Disconnect and pause dependent Automations |
| `GET /connection-grants/{thread\|task\|automation}/{id}` | Read effective work configuration |
| `PUT /connection-grants/{thread\|task\|automation}/{id}` | Replace explicit work access |
| `DELETE /connection-grants/thread/{thread_id}/{grant_id}` | Revoke one direct Thread Grant |

Task create/PATCH and new `/agent-runs` requests also accept `connectionGrants`.
On PUT or Task PATCH send `expectedGrantIds` containing all Grant IDs from
the original read, including those being removed. Omission assumes an empty
set. A concurrent addition, removal or scope edit returns 409. Refresh the
work before editing again. Custom Workflow starts also accept Grants.
Each entry contains `connectionId`, `resources` (provider resource identifiers),
and `actions` (catalog action identifiers). Preserve the returned `id` and
`revision` when editing existing entries; a stale pair returns 409
`connection_grants_changed`. An empty array clears access.

`POST /daemon-nodes/{nodeId}/commands/{commandId}/connections` requires that
Computer's node credential and the active command lease. It returns a run
credential for `POST /connection-tools`, a stateless JSON-RPC endpoint used by
the runtime's stdio MCP proxy. A browser session never grants broker access.

## Verification boundaries

Automated tests use deterministic provider HTTP transports and actual database,
HTTP-route, command-delivery, and stdio transport paths. The
[deployment smoke test](#release-and-smoke-test) verifies registered OAuth apps,
consent policies, network routes, and real accounts.

See [the proposal](../proposals/connections-design.md) for unfinished provider
and management extensions, and [local development](../local-development.md)
for verification commands.
