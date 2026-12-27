# Channels, Connections and MCP

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| Relay MCP protocol and tools | `backend/relay/mcp/` (`http.py`, `server.py`, `catalog.py`, `access.py`, `credentials.py`, `operations.py`) | `app.py` ASGI route/lifespan, `api/projects/mcp.py` compatibility/token routes, `persistence/account/mcp_tokens.py`, daemon `relay-mcp*.ts` transport; `docs/system-architecture.md` §4 and `docs/guides/project-manager.md` |
| Service Connections and work access | `backend/relay/connections/`, `persistence/connection/`, `api/connections/` | `core/connections.py`, Automation occurrence snapshots, registry delivery, core MCP launcher, Connections page and work pickers; `docs/guides/connections.md` |
| Chat provider coordination | `backend/relay/persistence/chat/coordination.py`, `persistence/chat/store.py` | `api/chat/integrations.py`, chat concurrency/coordination/query-bound tests; `docs/guides/chat-integrations.md` |
| Chat configuration and credentials | `backend/relay/persistence/chat/store.py`, `integrations.py`, `secrets.py`; pure `chat/rules.py` | migration `20261106_0117`, configuration concurrency/legacy/migration tests; `docs/guides/backend-operations.md` |
| Chat audit and conversation records | `backend/relay/persistence/chat/audit.py`, `conversations.py` | `persistence/chat/store.py`, `api/chat/gateway.py`, migration `20261106_0116`, chat record tests |

### Relay MCP call

```text
runtime stdio -> Node bridge -> POST /api/v1/mcp -> Python SDK/catalog
             -> bearer/resource scope -> Task/Automation management or Project reads
             -> Project Bot writes or owner-reviewed proposal staging
managed run: runtime transport -> daemon-held command token -> same endpoint
```

The stateless Python endpoint advertises `X-Relay-MCP-Stateless: 1` on
initialization, discovery and tool listing. Within one run credential the proxy
can share identical concurrent probes only with this marker and no session ID.
It keeps no completed responses. After successful negotiation the bridge may consume the
immediately following empty `notifications/initialized` for that credential.
Sessionful responses, extended frames and tool requests still go to Python.

Python owns the catalog and application dispatch. The Node bridge only forwards
protocol messages. `api/projects/mcp.py` retains token and compatibility JSON
routes; it is not the MCP protocol implementation. Service Connections use a
separate `/connection-tools` endpoint and work Grants. Check
`test_relay_mcp_api.py`, `test_relay_mcp_protocol.py` and
`test_relay_mcp_transport.py` under `backend/tests/api/`, plus the daemon's
`relay-mcp*.test.ts` tests, when changing this boundary.

- **Chat channels are off by default.** `RELAY_CHANNELS_ENABLED=1` is what mounts the chat routes (`/chat-integrations`, `/internal/chat/*`) — `is_channel_route` in `backend/relay/api/contract.py` is the one seam that classifies them — and `NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=1` (`web/src/lib/features.ts`) is what gives the web build its `/channels` route, palette command, and `G H` chord. Both must be set together. The chat store is still built and tested (the `relay-chat` gateway package was removed); a new chat route must sit under one of those prefixes or the native provider prefixes (`/telegram/`, `/feishu/`) or it escapes the switch.

- `backend/relay/persistence/chat/store.py` — chat integration storage, with
  per-integration encrypted credentials and indexed configuration, audit, and
  conversation records. Pure shared rules live in `chat/rules.py`;
  `chat/provider_health.py` probes and provisions provider connections.
