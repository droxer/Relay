# Chat integration backend

Channels are disabled by default. The Python backend receives Feishu direct
messages. Discord, Telegram and Lark still require a separate gateway.

## Enable Channels

- Set `RELAY_CHANNELS_ENABLED=1` on the backend and build the web client with
  `NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=1`.
- Configure and retain `RELAY_CHAT_SECRET_KEY`, a Fernet key, in the deployment
  secret manager. Relay uses it to encrypt provider credentials.
- For an external gateway only, configure `RELAY_CHAT_TOKEN` for its bearer credential.

## Connect Feishu to Project Bots

1. Create a custom app on the [Feishu Open Platform](https://open.feishu.cn/).
   Enable the bot and grant it permission to receive private messages and
   send messages as the app. See the [Feishu messaging guide](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1).
2. In Relay, an admin opens **Channels**, creates a **Feishu** connection and
   enters the public HTTPS backend origin, App ID, App Secret and Verification
   Token. If you specify a tenant, use its tenant key.
3. Copy the displayed callback URL into the Feishu event subscription settings.
   Use HTTP callbacks with the Encrypt Key empty. Relay checks the Verification
   Token over HTTPS and answers the URL challenge. Subscribe to
   `im.message.receive_v1` and publish the app to the intended users.
4. Send `/id` privately to the app. This setup command works before activation
   and returns only the sender’s open ID and chat ID. Verify the sender’s identity
   before linking the open ID to the project owner's Relay user ID. Add the chat
   ID to **Allowed conversations**. Check the connection and activate it.
5. The owner opens each Project Bot's settings, selects the connection under
   **Feishu** and saves. Each bot starts off. Select **Off** to disconnect it.
   A linked sender acts with the owner's Project Bot permissions, including
   managing Tasks and starting execution.

Send a plain text DM when one bot is enabled. With several bots, send
`@Atlas What is blocking launch?` using the bot's name. An unaddressed message
lists the choices. Give bots distinct names. Groups and attachments are ignored.
Relay keeps a separate Project Conversation per bot and sender. Replies are
best effort. The backend waits up to five minutes and sends up to 5,000
characters. Longer results and work that finishes after a restart remain in Relay.

## Identity and access

An external client resolves provider identity through
`POST /api/v1/internal/chat/identity/resolve`. Active identity links associate
provider, external User, and optional tenant identifiers with a Relay User.
Authorization is enforced by the backend, including ownership checks on
conversation/session bindings.

Chat-service calls authenticate with `Authorization: Bearer <RELAY_CHAT_TOKEN>`.
User-scoped calls carry `X-Relay-User-Id`; this is a non-admin actor restricted
to that User's accessible records. The runtime integration endpoint,
`GET /api/v1/internal/chat/integrations/runtime`, returns active provider settings
only to the chat service. Never expose its answer or credentials to a browser.

The [API reference](../api.md) owns current routes and concurrency behavior.
Route implementations are in `backend/relay/api/chat/`; pure provider rules and
health/provisioning are in `backend/relay/chat/`.

## Storage, concurrency, and upgrades

`backend/relay/persistence/chat/` stores indexed configuration, per-integration
encrypted credentials, audit entries, conversation bindings, and identity links.
Public metadata returns credential key names without decrypting values.
Provider activation, health checks, and secret rotation are exclusive per
integration across PostgreSQL replicas; conflicting operations return 409.

Budget one additional PostgreSQL connection per in-flight provider operation,
in addition to the API/worker pools and notification connections. The guard
holds a dedicated transaction through the provider wait without retaining a
mutable configuration row lock. Cancellation or provider failure releases it.

When upgrading from shared-document storage, stop old API and worker processes
before migrating; older writers do not participate in the new coordination.
Retain the existing encryption key. Follow the
[chat migration and rollback cautions](backend-operations.md#per-integration-chat-configuration-and-credentials)
and [migration guide](../../backend/migrations/README.md).

Regression coverage lives in the backend chat API, concurrency, coordination,
credential migration, and query-bound tests. Provider network tests use local
fixtures; they do not establish a working production gateway deployment.
