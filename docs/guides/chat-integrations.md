# Chat integration backend

Channels are disabled by default. The Python backend receives Feishu and Telegram
direct messages. Discord and Lark still require a separate gateway.

## Enable Channels

- Set `RELAY_CHANNELS_ENABLED=1` on the backend and build the web client with
  `NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=1`.
- Configure and retain `RELAY_CHAT_SECRET_KEY`, a Fernet key, in the deployment
  secret manager. Relay uses it to encrypt provider credentials.
- For an external gateway only, configure `RELAY_CHAT_TOKEN` for its bearer credential.

## Find a channel

Every signed-in user can create and manage their own Feishu or Telegram
channels. Administrators see only their own channels here too. Connections
without an owner are inactive. Recreate them under the appropriate account.
Use a separate bot for each channel because Telegram allows one webhook per bot.

Give each channel a display name that identifies its purpose. Open **Resources → Channels** to
filter by provider or search by name, channel ID, tenant key or project.
**Your projects** shows non-archived projects you own that have selected
the channel. Other owners’ projects stay private.

![Channels with two Telegram integrations for different projects](../images/relay-channels.png)

[View the mobile layout](../images/relay-channels-mobile.png)

Open a row to manage its connection, links and activation. If two channels
in the same provider have the same name, match the ID in Project Bot settings
to the ID in the channel list. Each Project Bot can select one channel per
provider. Each Channel can serve one Project Bot at a time.

Open an active Channel and choose an enabled Project with a Project Bot.
**Switch Project** moves incoming messages and future Automation reports to
the new Project. If the destination has a Channel of the same provider,
confirming the switch replaces it. **Unbind** stops routing without removing
the linked account. Archiving a Project releases its Channels. Restoring it
recovers only Channels that are still free.

## Connect Feishu to Project Bots

1. Create a custom app on the [Feishu Open Platform](https://open.feishu.cn/).
   Enable the bot and grant it permission to receive private messages and
   send messages as the app. See the [Feishu messaging guide](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1).
2. In Relay, open **Resources → Channels**, create a **Feishu** connection and
   enter the public HTTPS backend origin, App ID, App Secret and Verification
   Token. If you specify a tenant, use its tenant key.
3. Copy the displayed callback URL into the Feishu event subscription settings.
   Use HTTP callbacks with the Encrypt Key empty. Relay checks the Verification
   Token over HTTPS and answers the URL challenge. Subscribe to
   `im.message.receive_v1` and publish the app to the intended users.
4. Send `/link` privately to the bot. A reply confirms the callback and reply
   path. Paste your own reply into **Link account** within 10 minutes.
   Relay links the private chat to your signed-in account.
   Select **Check setup**, then **Activate**. The `/id` command
   remains available for inspecting the open ID and chat ID.
5. The owner opens the Project Bot's settings, selects the connection under
   **Feishu** and saves. Each bot starts off. Select **Off** to disconnect it.
   A linked sender acts with the owner's Project Bot permissions, including
   managing Tasks and starting execution.

## Connect Telegram to Project Bots

1. In **Resources → Channels**, create a **Telegram** channel with the bot
   token and a public HTTPS origin that routes to the Relay backend.
2. Select **Register webhook**. This replaces the bot's existing webhook.
   Relay verifies the registered URL and checks the secret on incoming updates.
3. Send the bot a private `/link` message from your Telegram account. Paste the
   reply into **Link account** within 10 minutes. Relay links that Telegram
   account to your signed-in Relay account. Only use your own reply.
   Select **Check setup**, then **Activate**.
4. In the Project Bot's settings, select this **Telegram** channel and save.
   Telegram and Feishu are independent and both start off. Only link senders
   you trust with the owner's Project Bot permissions.

## Messaging a Project Bot

Send `/start` or `/help` to check which Project Bot is connected.
Send a plain text DM or address the bot by name, for example
`@Atlas What is blocking launch?` Groups and attachments are ignored.
Relay keeps a separate Project Conversation per bot and sender. In Relay, the Discussions list and conversation header show which
channel started the conversation. Conversations started in Relay have no
channel label. Replies are
best effort. The backend waits up to five minutes and splits long replies into up to
three numbered messages. Each message fits within 5,000 UTF-16 units on Feishu
or 4,096 on Telegram. Longer results and work that
finishes after a restart remain in Relay.

Agent replies use Telegram text entities and Feishu rich-text posts for
headings, emphasis, web links and code blocks. Lists and tables use plain
text markers so they stay readable on narrow screens. Feishu displays inline
code in bold. Relay keeps tool previews and decision commands literal, even
when they contain Markdown.

### Answering permission prompts

During the five-minute reply window, Relay sends the linked private chat the
tool name, an input preview and commands for the pending prompt. Review the
preview and copy the entire `/allow` or `/deny` line back to the bot. Approval
applies once. Lines beginning with `>` are the runtime preview. Use only the
commands below the preview. Relay makes up to three attempts to send an open
prompt. If you need more context, review the prompt in Relay first.

For questions, copy the entire command line and put one answer per question
below it in the same message, in order.

- Use `/answer` to send your own words. Numbers are treated as written answers.
- Use `/pick` for numbered options. For a question marked **one or more**,
  enter choices like `1,3` on one line. For a question without options in
  the same request, write your answer on its own line.

If the preview is shortened, review the full request in Relay before deciding.
An invalid selection leaves the request open so you can correct it.
The commands identify the bot and prompt. They only work in the linked conversation while the prompt
is open. After the reply window, follow the Project Conversation in Relay.

## Identity and access

An external client resolves provider identity through
`POST /api/v1/internal/chat/identity/resolve`. Active identity links associate
provider, external User, and optional tenant identifiers with a Relay User.
Authorization is enforced by the backend, including ownership checks on
conversation/session bindings. Include `integrationId` on gateway requests
to identify the channel. Relay rejects requests without it and duplicate
links within a channel.

Gateway mappings are scoped to the integration, sender, tenant, room and
thread. After upgrading, reselect the conversation in the external gateway.
Old mappings lack the integration and sender information required for safe
reuse. Native Telegram and Feishu conversations retain their existing bindings.

Chat-service calls authenticate with `Authorization: Bearer <RELAY_CHAT_TOKEN>`.
Disabling Channels also disables this credential on ordinary API routes.
User-scoped calls carry `X-Relay-User-Id`; this is a non-admin actor restricted
to that User's accessible records. The runtime integration endpoint,
`GET /api/v1/internal/chat/integrations/runtime`, returns active Discord and Lark settings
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
