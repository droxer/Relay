# Deploying to Railway and Cloudflare

`deploy.sh` provisions Relay on Railway, sets up Cloudflare routing, and
verifies the release. For the service boundaries and request paths, see the
[deployment architecture](../docs/guides/deployment-cloudflare.md#deployment-architecture).
The script calls the Railway GraphQL API and the Cloudflare v4 API
directly, so it needs only `curl`, `jq`, `openssl`, `git`, `python3`, and
`docker` (to build the web export) — no `railway` or `wrangler` CLI.

| Host | Serves | Runs on |
| --- | --- | --- |
| `get-relay.cc` | web UI (static export) | Cloudflare Worker `relay-web` |
| `api.get-relay.cc` | API, SSE, daemon control requests, install script | Railway `relay-backend` |
| `ingest.get-relay.cc` | Daemon event and report writes forwarded by the Worker on the API host | Railway `relay-daemon-ingest` |
| — | Procrastinate background jobs (`backend/Dockerfile`) | Railway `relay-worker` |
| — | database | Railway `Postgres` (template) |
| — | skill files and artifact snapshots | Cloudflare R2 |

Set `WEB_HOSTING=railway` to serve the UI from a Railway `relay-web` service
(`web/Dockerfile`, the export behind Caddy) instead; `docker` is then not
needed.

## Before the first run

1. **Cloudflare:** add `get-relay.cc` as a zone and point the registrar at
   Cloudflare's nameservers. Create an API token scoped to that zone with
   *Zone: Read*, *DNS: Edit*, *Zone Settings: Edit*, *Transform Rules: Edit*,
   *Cache Rules: Edit*, and *Workers Routes: Edit*, plus the account
   permission *Workers Scripts: Edit*.
2. **Railway:** create an account or workspace token (a project token cannot
   create projects), and give the Railway GitHub app access to
   `droxer/Relay`.
3. **Config:** `cp deploy/config.example.env deploy/.env` (or
   `deploy/config.env`) and fill in the two tokens. Git ignores both; never
   commit them.
4. **R2:** the API and worker share skill files and artifact snapshots through
   R2. Create the bucket and its token by hand
   ([§ 6](../docs/guides/deployment-cloudflare.md#6-r2-for-artifact-snapshots-and-skill-bundles-optional))
   and set the four `RELAY_R2_*` keys.

## Running it

For routine code changes, push the commit to the configured GitHub branch,
then run one command from the repository root.

```bash
./deploy/deploy.sh update
```

`update` deploys the branch head (or `RAILWAY_DEPLOY_COMMIT`) and checks the
live endpoints. Local edits are excluded. It uses the existing API, background
worker, Postgres, and any configured ingestion service. It keeps their Railway
settings and skips DNS and zone setup. The web build still uses the configured
origins and commit ID. The script checks web and ingestion route ownership
before starting builds and again when publishing each Worker. Invite email
checks during `update` use the API's resolved Railway settings, including
when the local mail settings differ or are absent.

### Incremental updates

```bash
./deploy/deploy.sh update            # detect changes and verify
./deploy/deploy.sh update --full     # rebuild and release everything
./deploy/deploy.sh update --web      # force only the UI and its hosting runtime
./deploy/deploy.sh update --backend  # force API, worker and optional ingest
```

An automatic update without a previous verified release runs a full release.
After verification, the script atomically records input fingerprints and deployed versions under
`.relay/deploy/` (override with `DEPLOY_STATE_DIR`). Keep that directory between
runs to reuse the record. Each project, environment, repository and site has a
separate record. A missing or unreadable record causes a full release.

The script compares Git tree entries from the selected commit, including deleted
files and file modes. Changes under `web/` and the web Worker files rebuild the
UI. Changes under `backend/`, `packages/relay-daemon/` and the ingestion Worker
rebuild the backend group. Shared and unrecognized files affect both groups.
Files in `docs/` and top-level Markdown files are ignored. Public build settings
also participate in the comparison.

Each skipped group must still match its recorded live version. Railway services
must report the recorded successful deployment IDs. Workers hosting requires
the expected route and the web build ID from `/version.json`. Missing routes,
failed deployments, manual rollbacks and unavailable version checks cause the
affected group to run again. Even an unchanged release checks the endpoints.
Use `--full` to repair changes outside these checks, such as a Worker edited in
the Cloudflare dashboard. Explicit scopes bypass change detection for both
groups. Use them only if the other group can safely stay at its current version.

Logs show the release plan, elapsed seconds per stage and total wall time.
Overlapping deployments share time. Ingest duration includes the time until
the script first observes its result. `DEPLOY_POLL_SECONDS` defaults to 3.

### Optional shared backend image

By default Railway builds each service from GitHub. To use a shared image,
configure `RELAY_BACKEND_IMAGE_REPO` with a registry path you control, for
example `ghcr.io/your-org/relay-backend`. Set up Docker Buildx with Linux
amd64 support, authenticate Docker for pushes and grant all backend services
pull access before enabling this option. Check the repository visibility
before the first push. No registry credentials belong in this setting.

With this option, a backend release builds the validated commit once locally,
pushes the commit tag and pins each backend service's Railway source to the
same returned SHA-256 digest. This changes the service sources. The API still
runs migrations before either dependent service starts. Keep the repository
configured on every release machine. To switch back, restore the original
GitHub service sources with automatic deployments disabled, clear the option
and run a full update. A configuration update requires the serving image
digest in Railway metadata and stops before writing if it cannot resolve it.

### Provisioning and manual releases

Use `./deploy/deploy.sh up` for first setup, a missing service, or changes to
service profiles, domains, or Cloudflare settings.
It provisions the infrastructure, deploys the code, and runs the same checks.

Merging a PR or pushing a commit must not trigger a deployment. The manual
release disables all existing target-service autodeploy triggers before any
build starts, including a retained `relay-web` service when Cloudflare hosts
the UI. It leaves that service available for rollback without deploying it.
Existing Railway connections adopt this policy on the first
manual release using this script; local code changes alone do not alter live
Railway settings.

```bash
deploy/deploy.sh up          # provision Railway and Cloudflare, then release and verify
deploy/deploy.sh update      # release and verify an existing deployment
deploy/deploy.sh config      # apply variables and redeploy the currently running commits
deploy/deploy.sh railway     # project, Postgres, services, variables, custom domains
deploy/deploy.sh cloudflare  # DNS records, TLS Full (strict), origin-lock header, cache rules, speed settings
deploy/deploy.sh verify      # probe the live hostnames
deploy/deploy.sh mail        # check the invite email token and sender (also run by verify)
deploy/deploy.sh agent-ids   # read Computer ID migration status from backend startup logs
deploy/deploy.sh status      # check every service's deployment and probe the hostnames
deploy/deploy.sh restart     # restart the API, worker, and Railway web UI (see below)
deploy/deploy.sh region      # move Postgres and the services to RAILWAY_REGION (see below)
```

To enable [Channels](../docs/guides/chat-integrations.md), set
`RELAY_CHANNELS_ENABLED=1` in your local deploy config. Supply a persistent
Fernet key as `RELAY_CHAT_SECRET_KEY` if the backend has none. An existing
backend key takes precedence. For an existing installation, apply the backend
settings with `deploy.sh config` and release the matching code and rebuilt
web client with `deploy.sh update`. The web build takes its public flag from
the same switch. Editing the local file alone changes no running service.
When the API enables Channels, `update` checks that the worker also enables
them and uses the same chat encryption key. Run `deploy.sh config` to restore
the worker references if that check fails.

Use `./deploy/deploy.sh config` to apply environment variables on an existing
installation. Before writing, it checks that every target service exists and
identifies the Git commit each is serving. It syncs managed backend settings
and defaults, updates references on the worker and optional daemon ingest
service, and syncs web origins when Railway hosts the UI. References include
settings added directly to the API in Railway. The ingestion service keeps
its own role, concurrency and database pool settings. To disable invite
email, set all three mail variables to empty strings.

The command deploys each service at its own running commit, starting with
the API. It waits for Railway deployment success and checks each available
health endpoint before continuing. Pre-deploy commands run again. Even if the
saved values match, it repeats the deployment so a retry can recover from a
partial failure. A failure stops the sequence and leaves earlier changes in
place. No separate `update` is needed.

`config` skips Postgres, infrastructure provisioning and Cloudflare publication.
Use `up` for a new domain or Cloudflare Worker build settings. Use `railway`
to provision services, Postgres and domains without publishing an app build.

`up` and `update` resolve the source once and pin every selected service to the same
commit. The web build reuses the validated Git source.
For private repositories configure Git credentials, or set
`RAILWAY_DEPLOY_COMMIT` to a full 40-character SHA. Releases remove automatic
deployment triggers for each target service in the selected environment, so
later pushes and merged PRs do not deploy independently. `GITHUB_BRANCH` is
used only to resolve a SHA when no explicit commit is supplied.

`railway` also removes explicitly blanked email settings before reconciling the
worker's references. With `WEB_HOSTING=railway`, each deployment refreshes the web service's
API and site build origins from the config before deploying it.

The first `railway` run prints the generated `RELAY_ADMIN_TOKEN` once. Keep
it: it seeds the admin bearer token on the backend's first boot. Later runs
read secrets back from Railway and never rotate them.

Railway publishes a custom domain's DNS records shortly after the domain is
added. If `cloudflare` warns that they are not ready, re-run it a minute later.
Certificates are issued through the `_acme-challenge` records, which stay
DNS-only, so the traffic records can be proxied from the start.

The Computer ID data migration runs automatically when the backend starts,
including production deployments through `up`, `update` or `config`. After deployment,
run `deploy.sh agent-ids` to read its status from the newest successful backend
deployment's logs, even if a later release failed. This command only reads
Railway: it does not create resources or require direct database access.
It exits successfully for `agent-computer-ids converged`, and nonzero for
pending records, missing status logs, or no recent successful deployment.
The result is a startup snapshot; daemon registration may repair records
afterward. For a current read against an accessible database, run
`relay check-agent-computer-ids` with that database's `DATABASE_URL`.

### Status and restarts

Railway calls a hung process `SUCCESS`: its `ON_FAILURE` restart policy only
fires when the process exits, and the health check runs only during a deploy.
So `deploy.sh status` does not trust deployment status alone. For each service
— Postgres, the API, the worker, and a Railway-hosted web UI — it shows the
serving deployment and how long ago it last logged, and it probes the API at
`/api/v1/auth/status` (and the Railway web UI at `/`). It exits nonzero when a
service has no running deployment, has crashed, or its hostname does not
answer 200. A hung API looks like a 502 here, with Railway's HTTP logs
reporting `connection dial timeout` to the instance.

`deploy.sh restart` restarts the API, then the worker, then a Railway-hosted
web UI, waiting for each to come back. Name services to restart only those:
`deploy.sh restart backend`, `worker`, `web`, or `postgres` (Postgres is
restarted only when named, since the API is offline while it comes back). A
restart keeps the same instance; if Railway refuses it, or the API still does
not answer within `RESTART_HEALTH_SECONDS` (default 120), the script redeploys
the same build, which starts a fresh instance and reruns the pre-deploy
migrations. Use `update` to deploy a new commit.

## The web UI Worker

The script first builds the export of the release commit in Docker (`web/Dockerfile`'s
`build` stage, fed by `git archive`, so nothing from the working tree is used
and the remote source never runs on this machine). The Docker build sets
`RELAY_BUILD_ID` to the full release commit SHA, so `/version.json` and the
client identify the last web release. Backend-only updates leave this ID
unchanged. The local build uses a temporary copy of the pinned Dockerfile
with BuildKit cache mounts for npm and `web/.next/cache`. Railway continues
using the portable Dockerfile. When both groups change, the local export
must succeed before the API deploys. Once the API is ready, the background
worker and optional daemon ingest deploy concurrently. After both succeed, the release uploads the export through the Workers direct-upload API
(`workers_deploy.py` skips files Cloudflare already holds). It includes
`deploy/workers/worker.js` and `deploy/workers/_headers` from the same commit,
then routes `get-relay.cc/*` to the Worker. A failed backend leaves the
previous UI in place. The Worker redirects `/install.sh` to the API origin
(its `RELAY_API_ORIGIN` binding), so the published
`curl -fsSL https://get-relay.cc/install.sh | bash` reaches the script.

`cloudflare` gives the web host a proxied record: an existing one is kept,
otherwise it adds `AAAA 100::`. Moving from the Railway web service is
therefore zero-downtime — the route answers in front of the old CNAME — and
deleting the route in the dashboard is the rollback. Once `verify` passes,
delete `relay-web` in Railway; the script never deletes services, records, or
someone else's route.

## Railway service configuration

The script sends explicit settings from `deploy/services/backend.json`,
`deploy/services/worker.json`, and `deploy/services/web.json` to
`serviceInstanceUpdate`. It clears the legacy
Config as Code path, sets the Dockerfile, migration command, health check,
restart policy, and replica count before connecting the repository. The API
builder is `RAILPACK`; Railway uses the specified Dockerfile when present.
`DOCKERFILE` was a config-file value and is not a GraphQL `Builder` enum. The backend
and worker stay always-on. No `railway.json` or `railway.toml` is used.
Railway's CLI IaC is an alternative management workflow; this script uses the
public API directly and does not evaluate `.railway/railway.ts`.

The release phase sets repository sources through `serviceInstanceUpdate`,
avoiding `serviceConnect`, which can start a branch-head build and create an
automatic deployment trigger. It removes existing triggers before requesting
an explicit deployment pinned to the intended SHA and waits for that ID.

The backend's single pre-deploy command runs `/bin/sh -c` to apply Relay's
Alembic migrations and then initialize the Procrastinate schema
(`relay worker-schema`, idempotent), joined with `&&` so a failed migration
stops deployment. Railway accepts at most one entry in `preDeployCommand`.
The API runs `relay serve` with `RELAY_BACKGROUND_MODE=external`, so it starts
no embedded scheduling loops. The separate `relay-worker` service runs
`relay worker` from the same image and commit. The worker references the API's
variables through [Railway references](https://docs.railway.com/variables/reference),
including custom scheduler settings, database credentials,
R2 keys, mail, and domain settings. Listener settings (`PORT`, `HOST`) and
Railway platform variables stay service-specific. Each service gets at least
35 seconds of draining time, preserving a longer configured value.

The release waits for the API's migrations and health check before connecting
or deploying the worker. A failed API release leaves the previous worker
deployment running. A failed worker release stops publication of the
Cloudflare-hosted UI. With `WEB_HOSTING=railway`, the UI builds alongside the
API and the release reports failures from all attempted services.
The script disables GitHub autodeploy triggers on its target services so they
follow this release ordering.

The worker has no HTTP listener, healthcheck, public domain, or volume. Railway
restarts either service independently on failure. A successful worker deployment
confirms process startup, not completion of a scheduled job; inspect its logs
and PostgreSQL heartbeats for job health.

### Isolate daemon ingestion

The hosted Relay deployment uses `DAEMON_INGEST_DOMAIN=ingest.get-relay.cc`.
For another Cloudflare zone, choose an unused subdomain of that zone. Set
the hostname in your local deployment config and use an updated checkout.
Run `deploy/deploy.sh up` to provision the ingestion service and its DNS records.
Subsequent code changes use `deploy/deploy.sh update`.

The release probes the origin's health, checks its edge lock, and checks that
requests to the browser API return `404` before installing the Worker route.
`deploy/deploy.sh status` includes the ingest service when configured. Use
`deploy/deploy.sh restart daemon-ingest` to restart it independently. See the
[daemon ingestion guide](../docs/guides/deployment-cloudflare.md#daemon-ingestion)
for routing, limits, and how to return writes to the main API.

### Upgrade from the combined service

Before the first split release, configure the four `RELAY_R2_*` keys in the
deploy config and set `RELAY_BLOB_STORE=r2` plus those keys on the existing
backend service. Keep its current volume and combined start command while
migrating. In that running backend's shell, run:

```bash
relay migrate-blobs-to-r2 --data-dir /data --dry-run
relay migrate-blobs-to-r2 --data-dir /data
```

Repeat the dry run until no objects remain to move, then run
`deploy/deploy.sh up`. Existing volume-only files cannot be read by the
new worker until migrated. The script neither detaches nor deletes the old
volume. New installations need no migration.

For rollback to a combined service, stop the separate worker first, then set
the backend start command to `relay serve-with-worker` and redeploy. Keep the
queue schema and R2 configuration. The next scripted `railway` or `up`
run restores separate services; a permanent rollback also requires reverting
the deployment profiles. Local edits alone change no production resources.

## Region

Every API call crosses the distance between Cloudflare and Railway, so the
services run in `RAILWAY_REGION`, near the users (default
`asia-southeast1-eqsg3a`, Singapore; production moved there from US East on
2026-10-16, which cut a warm API call from ~300 ms to ~110 ms from Shanghai).
`railway` applies it to every service it configures as `multiRegionConfig`,
clearing any other region so a changed value moves a service rather than
adding a second copy; it takes effect on the next deploy. A new Postgres is
redeployed into the region right away, while it is still empty. An existing
Postgres is never moved by `railway`: that migrates its volume offline, so a
re-run only warns when the database sits elsewhere.

### Moving region

`deploy.sh region` moves Postgres, then the backend, then the Railway web
service if there is one, redeploying each in `RAILWAY_REGION` and stopping at
the first that does not come up. The API is down while the Postgres volume
migrates (about a minute for 125 MB). It refuses to run unless
`CONFIRM_REGION_MOVE` names the target region. Back up first:

1. Railway → *Postgres* → *Settings* → *Networking* → add a **TCP proxy** on
   port 5432 (the database is private otherwise; Hobby workspaces have no
   manual volume backups).
2. Dump with a `pg_dump` of the server's major version (Postgres 18 here):
   `docker run --rm -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGDATABASE -v "$HOME/relay-backups:/out" postgres:18 pg_dump --format=custom --no-owner -f /out/prod.dump`
   with the proxy host/port and the service's `PGUSER`/`PGPASSWORD`/`PGDATABASE`.
3. Prove it restores: load it into a throwaway `postgres:18` container and
   compare row counts (`sessions`, `users`, `session_events`, `alembic_version`)
   with production.
4. `RAILWAY_REGION=<region> CONFIRM_REGION_MOVE=<region> deploy/deploy.sh region`,
   then `deploy/deploy.sh verify`, and compare the row counts again.
5. **Delete the TCP proxy.**

Set `RAILWAY_REGION` in `deploy/.env` too, or the next `railway` run will
place the services back in the old region.

## Interrupted runs

Railway read requests retry transient connection failures up to three times,
with short backoff. Mutations are not replayed automatically because a lost
response may follow a successful write. After an interruption, re-run the
failed phase; existing services, DNS records and secrets are reused. If `up`
stops during Cloudflare setup, resume with:

```bash
deploy/deploy.sh cloudflare
deploy/deploy.sh update
```

## What it sets

**Backend variables:** `DATABASE_URL` (a reference to `Postgres`),
`RELAY_BACKGROUND_MODE=external`,
`RAILWAY_DEPLOYMENT_DRAINING_SECONDS` (minimum 35),
`RELAY_PUBLIC_BACKEND_URL`, `RELAY_PUBLIC_WEB_URL`, `RELAY_CORS_ALLOW_ORIGINS`,
`RELAY_SESSION_COOKIE_DOMAIN=.get-relay.cc`, `RELAY_FORCE_SECURE_COOKIES`,
`RELAY_EDGE_SECRET`, `RELAY_CLIENT_IP_HEADER=CF-Connecting-IP`,
`RELAY_ADMIN_TOKEN`, and the required R2 keys. **Background worker:** references
the backend variables, uses external background mode, and has its own draining
time. **Web:**
`NEXT_PUBLIC_RELAY_API_ORIGIN` and `NEXT_PUBLIC_RELAY_SITE_URL` (the web
origin, which makes the landing page indexable) are baked into the export at
build time (build arguments for the Worker, service variables with
`WEB_HOSTING=railway`).

For Gmail or GitHub OAuth, set each provider’s client ID, client secret and
callback URL together in the deploy config or on Railway’s `relay-backend`.
`config`, `railway` and `up` apply configured triples and leave omitted providers
unchanged. They use the local Fernet key only when the backend has none.
The worker and optional daemon ingest service reference the backend variables.
Users connect mailboxes in **Settings → Connections**. See [Connections deployment setup](../docs/guides/connections.md#deployment-setup)
for the exact variable names, callback URLs, and provider setup.

**Cloudflare:** a proxied CNAME for the API host and a proxied record plus
Worker route for the web host, DNS-only ACME and ownership records, SSL *Full
(strict)*, *Always Use HTTPS*, HTTP/3, 0-RTT, Early Hints, Smart Tiered Cache,
a Transform Rule that adds `X-Relay-Edge` to requests for the API host only,
and the five cache rules from § 3. Rules the script owns have a `relay_` ref. Rules without one are left
alone, and it never deletes a DNS record: if a host already points somewhere
else, the run stops and says which record to remove.

## Not automated

- WAF rate-limiting and bot rules (§ 5): plan-dependent, so add them in the
  dashboard.
- The R2 bucket, its lifecycle rules, and its API token.
- Nightly database backups (§ 7), which are not deployed yet.

## Certificate renewal

Cloudflare Universal SSL and Railway's origin certificates are free and renewed
automatically by their providers. No renewal job is needed. Keep Universal SSL
enabled and preserve Railway's DNS verification and ACME records; see
[Domain and TLS](../docs/guides/deployment-cloudflare.md#1-domain-and-tls).

## Rotating the edge secret

Set `RELAY_EDGE_SECRET=<old>,<new>` in `deploy/.env` and run
`deploy.sh config`. Once the backend accepts both secrets, run
`deploy.sh cloudflare` with the same config. This switches the edge rule
and the configured, active daemon ingestion Worker to the new secret.
Wait for that command to succeed before setting `RELAY_EDGE_SECRET=<new>`
and running `deploy.sh config` again.

## Source changes and releases

`up` and `update` build the selected GitHub commit. Local edits are excluded.
Before any deployment request, it fetches that exact commit into a temporary
Git object database and checks required backend/web build files and Railway
cache-mount constraints, including the worker and process-supervisor modules.
This happens before upgrading service configuration or requesting deployments.
It never checks out or runs remote files outside a
container. Railway builds GitHub services. Docker builds the local web
export and optional shared image. With `WEB_HOSTING=railway`, every attempted service deployment is
checked even when another fails; failure output includes deployment IDs, the
commit SHA, and build/runtime log tails. Log retrieval is best effort. Commit
and push Dockerfile or source fixes to the connected branch before releasing,
or push a commit and select its full SHA with `RAILWAY_DEPLOY_COMMIT`.

The backend caches the Node dependencies for the downloadable client before
copying the client source. The Python stage installs locked dependencies before
copying the backend source. Editing source alone can reuse both installation
layers on the same builder. Railway's cache mounts require literal
service-scoped IDs, so uv cache mounts are omitted to keep the image portable
across backend and backup services and different Railway projects.

## Tests

```bash
deploy/tests/run.sh
```

This runs the script against `tests/mock_api.py`, an in-memory stand-in for
both APIs (including Workers direct upload and routes), with Docker stubbed.
It runs a full provision, then a second run that must create or change nothing
and upload no unchanged asset, a move from the Railway-hosted UI, the
`WEB_HOSTING=railway` path, then the failure cases that must stop a run. The source checks validate committed Git fixtures, including a broken commit
whose working tree is already fixed. The mock rejects deprecated Config as Code, requires pinned release commits,
and checks foreign DNS conflicts. The API field shapes were checked against
Railway's live GraphQL schema, but no real account deployment is validated by
these tests. The first real `up` still needs end-to-end verification.

### Deployment queue timeouts

If a release reports `still QUEUED after 1200s`, Railway has not started the
build within the local wait limit. There are no build logs yet. Check the
specific deployment in Railway and [Railway status](https://status.railway.com/)
for queue delays. A timeout stops the local release and blocks web publication;
it does not cancel the Railway deployment, which may still proceed. Check its
status before starting another release. `DEPLOY_TIMEOUT_SECONDS` in the deploy
config controls how long the script waits; increasing it does not unblock a
Railway queue.
