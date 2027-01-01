# Daemon wire protocol and enrollment

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| Daemon command delivery and heartbeat | `backend/relay/daemon_registry/dispatch/commands.py`, `leases.py` | `persistence/daemon/commands.py` stages and publishes commands, `command_leases.py` claims and renews them, and `command_outcomes.py` records outcomes |
| Shared TypeScript domain contracts | `packages/relay-core/src/` | Python response shapes and `web/src/types.ts` |

### Backend / daemon / client token contract

- The per-user token lives at `~/.relay/daemon-nodes/<sandboxId>/credentials/<user>.token` on the daemon's host (created by whichever side starts first via `ensureDaemonNodeToken`); this directory must never be mounted into an agent sandbox. A one-time migration reads and deletes any token found at the legacy `<workspace>/.relay/daemon-nodes/<user>.token` path. `RELAY_DAEMON_TOKEN` overrides it (`RELAY_DAEMON_NODE_TOKEN` is the accepted legacy name). The backend stores only a SHA-256 hash; a fresh provision or explicit reissue returns the plaintext once. The legacy reveal route answers 409. Browser device setup issues the runtime credential at single-use redemption. Migration 0089 clears legacy database secrets, and the file-store import never carries a legacy node secret into the database.
- Re-registering a sandbox with a different token is rejected (401) — registration cannot rotate or hijack tokens. The daemon exits successfully on 401/410, asking the owner to run setup again after credential rejection; a 410 stops it at once, a 401 only when the next request repeats it (a proxy or lagging replica can answer one). New nodes require enrollment or authenticated admin registration.
- An authorized command poll revives a `stopped`/`failed` daemon record to `ready` (covers backend restarts); provisioning by user prefers the live daemon over offline placeholders.
- **Alive is not listening.** `online` comes from any authenticated observation within the liveness timeout (default 60 s; the daemon beats every fifth of it); `dispatchable` additionally needs a fresh command poll (`lastPollAt`, advanced only by `take_commands`, kept across registrations) or no poll yet. Dispatch admission uses `dispatchable`; the web and watcher read `online`. A `draining` heartbeat pins the poll observation to the epoch and the daemon sends it before aborting runs on shutdown; a drained node's poll leases nothing, and only a registration lifts the drain. An event that names a command or lease the node does not hold answers 409 (`CommandEventMismatchError`), never 401, which the daemon reads as revocation. The backend advertises `heartbeat.features` (`poll-liveness`, `state`) and the daemon skips beats while a poll is open only when told it may. See `docs/guides/daemon-heartbeats.md`.
- Deleting a non-managed node leaves a tombstone (`status: "deleted"` + `retiredAt`) instead of dropping the row — `retire_deleted` (`daemon_registry/nodes/admin.py`). Registrations, polls, heartbeats, and events from a deleted node answer `410`, matched by node id and by workspace identity so a daemon restart cannot resurrect it; the daemon shuts down on `410`. Re-enrolling the machine works because provisioning a fresh record gives registration a live row to land on.
- Wire routes (`/daemon-nodes/...`) and on-disk paths keep the historical `daemon-node` names for compatibility.

- Daemon backend protocol: `RELAY_DAEMON_HTTP_PROTOCOL` (default HTTP/1.1;
  `http2` opts in) — daemon calls use dedicated dispatchers with an isolated
  HTTP/1.1 command poll pool (`relay-daemon/src/backend-fetch.ts`), never the host's global
  `fetch` default. Without a server hint, keep idle connections for 20 seconds
  to cover the normal load and heartbeat intervals. With HTTP/2 on, a reset or stalled pool is replaced and
  three resets in five minutes fall back to HTTP/1.1 until restart. See
  `docs/guides/daemon-heartbeats.md`.

The daemon host’s private state directory (never mounted into an agent sandbox) holds tokens/logs:

```text
~/.relay/daemon-nodes/<sandboxId>/credentials/<user>.token         # daemon auth token
~/.relay/daemon-nodes/<sandboxId>/logs/*.jsonl                         # daemon structured logs
```

### Report delivery and retries

When the server advertises `report-batches`, each daemon shares one upload
slot across live events and replay batches.
Queued uploads keep their original deadlines. Heartbeats and command polls
bypass the slot, and retry delays happen after releasing it. If the prior
request is still finishing, ingestion waits up to 150 ms for one successor
per Computer before returning the existing busy response.

With `gzip-reports`, a daemon can gzip event and batch JSON of at least
1 KiB when it saves bytes. The digest still covers the original JSON.
Ingestion bounds both wire and decoded bytes, rejects incomplete or
concatenated gzip members, and authenticates before decompression. During
a rolling update an older ingestion service can reject compressed JSON
with a JSON decoding error or 415. Only then does the daemon try the
original body once. Application validation failures do not trigger a resend.

Live output waits 25 ms for the first batch and 100 ms for subsequent
batches. Explicit flushes, size limits and the busy deadline still apply.

A successful `run.files` with `X-Relay-Preview: offer` can return
`X-Relay-Preview: accepted`. For a durable terminal POST to `/events`, the
daemon may then send `X-Relay-Preview: references` and replace matching
Base64 values (at least 4096 characters) with `@` and the lowercase SHA-256
of the Base64 text. The authenticated worker restores the original bytes
before checking the digest, enforcing the same expanded size limit.
The 32 MiB worker cache scopes entries to node, command, lease, session
and run. Entries expire after ten minutes. A miss (412) or legacy rejection
falls back to the original report. The outbox, receipt identity, replay
batches and final artifact indexing retain the complete original payload.

Live delivery and replay share server retry deadlines. Transient failures for
reports of at least 256 KiB back off exponentially from one second to five
minutes. A longer server delay wins. If the compact terminal event also hits
413, keep the original on disk and wait at least a minute. Three such refusals
in the same daemon process quarantine the report across restarts. Existing
report inspection and retry commands apply. A permanent rejection of a
nonterminal report uses the existing quarantine immediately.

With batching enabled, new receipt releases can ride the next report.
An idle replay flushes them after 15 seconds from the first proof. Recovered
proofs, full batches and disk pressure bypass this wait. Only a confirmed
release removes the durable marker.

Computer load sampling stays independent of heartbeat and lease renewal.
Only a successful, fast `/load` response with `X-Relay-Load-Idle: 1` permits
skipping one upload. The normal five-second sample interval and 15-second
expiry remain unchanged.

Idle healthy transport diagnostics refresh every minute. A recovered
incident keeps its first 30-second follow-up before returning to this cadence. Activity and faults
retain the shorter intervals. Health transitions still report immediately
outside a delivery backoff. Heartbeats and lease deadlines are unchanged.
