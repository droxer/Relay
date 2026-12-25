# Deploying Relay on Railway behind Cloudflare

Cloudflare routes API traffic at the edge and serves the static web UI by
default. Railway runs Relay's Python services and PostgreSQL. Follow
[deployment.md § 1](deployment.md#1-railway-postgres--backend) for the initial
Railway backend and database setup.

## Deployment architecture

| Hosted entry point | Cloudflare | Railway |
| --- | --- | --- |
| `get-relay.cc` | `relay-web` Worker serves the Next.js static export. | With `WEB_HOSTING=railway`, Caddy serves the export from `relay-web` and Cloudflare proxies the web host. |
| `api.get-relay.cc` | Proxies the public API and runs the `relay-daemon-ingest` routing Worker when ingestion is split out. | `relay-backend` serves login, Tasks, Threads, SSE, and daemon registration, heartbeats, and command polling. |
| `ingest.get-relay.cc` | DNS-only record for the origin used by the routing Worker. | `relay-daemon-ingest` accepts daemon event and report writes and uses the same PostgreSQL database as `relay-backend`. |

```mermaid
flowchart LR
    browser[Browser]
    daemon[Daemon on a Computer]
    subgraph edge[Cloudflare]
        web[relay-web static assets]
        api[api.get-relay.cc]
        route[relay-daemon-ingest Worker]
    end
    subgraph railway[Railway]
        backend[relay-backend]
        ingest[relay-daemon-ingest]
        db[(PostgreSQL)]
    end
    browser -->|Load UI| web
    browser -->|API and SSE| api
    daemon --> api
    api -->|API and daemon control requests| backend
    api -->|Daemon event and report POSTs| route
    route -->|ingest.get-relay.cc| ingest
    backend --> db
    ingest --> db
```

The browser loads the UI from the web host and calls the API host directly.
With `WEB_HOSTING=workers`, the release can retain a previous Railway
`relay-web` service for rollback. Cloudflare serves the web host while its
Worker route is active.

Daemon processes run on user devices or on Fly Machines and use the API host
for every request. Railway also runs `relay-worker` for background jobs, and
the scripted deployment uses Cloudflare R2 for skill bundles and artifact
snapshots.

The examples below use `app.example.com`, `api.example.com`, and
`ingest.example.com`. Use hostnames in the same Cloudflare zone for the
scripted deployment.

[`deploy/deploy.sh`](../../deploy/README.md) configures Railway services,
Cloudflare routing, origin protection, caching, and web hosting through both
platforms' APIs. It uses an existing R2 bucket and verifies the deployment.

## 1. Domain and TLS

1. Railway → backend service → *Settings* → *Networking* → *Custom Domain*:
   add `api.example.com`. Railway shows the routing CNAME and ownership TXT.
2. Cloudflare → *DNS*: add that CNAME, **proxied** (orange cloud), and the
   verification TXT with exactly the name and value Railway supplies. Keep
   TXT and any `_acme-challenge` CNAME DNS-only. Both routing and verification
   records are required; a missing TXT leaves the domain unverified.
3. Cloudflare → *SSL/TLS*: mode **Full (strict)**. Railway issues the origin
   certificate for the custom domain; if issuance stalls, switch the record to
   DNS-only until Railway reports the certificate, then proxy it again.
4. Turn on *Always Use HTTPS*.

**Free certificates renew automatically.** Cloudflare Universal SSL handles the
browser-to-Cloudflare certificate, including renewal, at no certificate cost.
Railway issues and renews the origin's Let's Encrypt certificate. No Certbot
container or renewal cron is needed. Keep Universal SSL enabled, the zone
active, and Railway's verification and ACME records in DNS (ACME records stay
DNS-only). See [Cloudflare Universal SSL](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/)
and [Railway TLS](https://docs.railway.com/networking/domains/working-with-domains#ssl-certificates).

## 2. Lock the origin to Cloudflare

Railway offers no inbound IP allowlist, so the origin lock is a shared secret.
Cloudflare adds it to every request; the backend refuses requests without it.

1. Generate a secret: `openssl rand -hex 32`.
2. Cloudflare → *Rules* → *Transform Rules* → *Modify Request Header* → new
   rule matching requests to the API host (`http.host eq "api.example.com"`):
   **Set static** `X-Relay-Edge` to the secret, so it never reaches any other
   origin. *Set* overwrites any value a client sends, so the header cannot be
   forged through the edge.
3. Railway backend variables:

   | Variable | Value |
   | --- | --- |
   | `RELAY_EDGE_SECRET` | the secret |
   | `RELAY_CLIENT_IP_HEADER` | `CF-Connecting-IP` |
   | `RELAY_PUBLIC_BACKEND_URL` | `https://api.example.com` |
   | `RELAY_PUBLIC_WEB_URL` | `https://relay.example.com` |
   | `RELAY_FORCE_SECURE_COOKIES` | `1` |

   Leave `RELAY_TRUST_PROXY_HEADERS` unset: Railway's edge has no stable
   address range to trust, and `RELAY_FORCE_SECURE_COOKIES` already gives the
   cookie `Secure`. Leave `SameSite=Lax`; section 8 adds the CORS origin and
   cookie domain the separately hosted UI needs.

With `RELAY_EDGE_SECRET` set, any request that reaches the Railway domain
directly (`*.up.railway.app`) gets `403`. `/healthz` stays open because
Railway's health check calls the container directly.

`RELAY_CLIENT_IP_HEADER` matters for rate limits: behind Cloudflare every
request's socket peer is an edge address, so login and webhook limits would
otherwise lump all callers at one Cloudflare location into one bucket. Relay
reads the header only on a request that carried the edge secret, and refuses to
start if the header is set without the secret.

**Rotating the secret.** `RELAY_EDGE_SECRET` takes a comma-separated list.
Add the new secret to the list and redeploy, switch the Transform Rule to the
new value, then remove the old one from the list.

**Anything that calls the backend must go through the edge.** Daemons,
supervisors, and the chat gateway use `RELAY_PUBLIC_BACKEND_URL`, which is the
Cloudflare hostname, so they pick up the header there. A service calling the
backend over Railway's private network would be refused — point it at the
public hostname.

### Daemon ingestion

With `DAEMON_INGEST_DOMAIN` set, the Worker on the API host forwards only
`POST /api/v1/daemon-nodes/{sandbox_id}/events` and
`POST /api/v1/daemon-nodes/{sandbox_id}/reports` to the ingest origin. The
Worker sets `X-Relay-Edge` from its secret binding. Relay also authenticates
the daemon and records durable report receipts in PostgreSQL.

The ingest service runs the backend image with `RELAY_HTTP_ROLE=daemon-ingest`
and exposes those two routes and `/healthz`. A separate process and a bounded
database connection pool reduce competition with browser API requests and
daemon command polls when output arrives in bursts. The deployed limit is four
concurrent writes, one per Computer, with up to eight PostgreSQL connections.
The service allows 30 seconds to read an upload across all chunks. This
deadline ends before report processing so it cannot interrupt a database
transaction. Overload and stalled uploads return `503` with `Retry-After: 1`.

The Worker also returns a retryable `503` if the ingest origin redirects,
cannot be reached, or lacks a valid HTTPS origin or edge secret binding.
The daemon can replay from its outbox without forwarding a report to a
redirect destination or adding load to the browser API.

To return event and report writes to `relay-backend`, clear
`DAEMON_INGEST_DOMAIN` and run `deploy/deploy.sh cloudflare`. The script removes
the matching Worker route even if the ingest service has already been
removed. Daemons continue using the same API URL. For rollout and
origin checks, see the
[deployment script reference](../../deploy/README.md#isolate-daemon-ingestion).

## 3. Caching

The backend already sends the right `Cache-Control` headers; the cache rules
make Cloudflare honor them and keep dynamic traffic out of the cache.

Cloudflare → *Caching* → *Cache Rules*, in this order:

| Match | Action | Why |
| --- | --- | --- |
| URI path starts with `/api/` | **Bypass cache** | JSON API and SSE streams. |
| URI path starts with `/profile-images/` | **Bypass cache** | Served `private`; access is per user. |
| URI path is `/install.sh`, `/computer/install.sh`, `/install.ps1`, or `/computer/install.ps1` | **Bypass cache** | Served `no-store`; it embeds the current bundle digest. |
| URI path starts with `/_next/static/` | Eligible for cache, edge TTL 1 year; status 400–599 no-store | Content-hashed filenames. A rollover can send a new chunk to the old instance, and that 404 must not stay at the edge. |
| URI path starts with `/computer/daemon-` | Eligible for cache, respect origin TTL | Digest-named, served `immutable`; a miss is served `no-store`. |

HTML pages fall through to Cloudflare's default (not cached), so a deploy is
visible immediately. Fixed-name files such as `/favicon.ico` are served
`no-cache` by Caddy and the backend, so the edge revalidates them instead of
keeping them by extension. Under `WEB_HOSTING=workers` the Worker answers the
web host ahead of the zone cache, so the `/_next/static/` rule only applies
when Railway serves the web UI; the Worker's own headers come from
`deploy/workers/_headers` and, for the responses `worker.js` builds, from
`worker.js` itself.

**Speed settings.** Turn these on as well; none of them touches response
bodies, so SSE is unaffected:

| Setting | Where | Effect |
| --- | --- | --- |
| HTTP/3 (with QUIC) | *Speed* → *Optimization* → *Protocol* | Faster connection setup, better on lossy mobile links. |
| 0-RTT Connection Resumption | same | A returning visitor sends its first request with the handshake. |
| Early Hints | *Speed* → *Optimization* → *Content* | `103` preload hints for scripts and styles while the page is in flight. |
| Smart Tiered Cache | *Caching* → *Tiered Cache* | An edge miss asks a regional Cloudflare cache before Railway — daemon bundles after a release reach Railway about once, not once per location. |

Leave off anything that rewrites or buffers responses — see section 4.

## 4. SSE

Thread streams are Server-Sent Events under `/api/`. Cloudflare closes a
proxied connection that sends nothing for 100 seconds; Relay sends a heartbeat
every 15 seconds, and the client reconnects with `Last-Event-ID` when a
connection ends, so the default `RELAY_STREAM_MAX_SECONDS` works. Keep the
`/api/` bypass rule above, and do not enable features that rewrite or buffer
responses on that path (Rocket Loader, Email Obfuscation, Zaraz).

## 5. Security rules

- **Rate limiting** (*Security* → *WAF* → *Rate limiting rules*): add an edge
  limit on `/api/v1/auth/`, `/api/v1/automations/*/webhook`, and — with the
  waitlist on — `POST /api/v1/waitlist` and `/api/v1/waitlist/invites/` as a
  first line; the backend's own limits stay in force behind it but are per
  process.
- **Bot protection:** daemons and supervisors are not browsers. Keep ordinary
  Bot Fight Mode disabled: WAF Skip rules cannot bypass it. If you use Super
  Bot Fight Mode or managed challenge rules, configure supported exceptions for
  `/api/v1/daemon-node`, `/api/v1/computer-authorizations`, `/install.sh`, and
  `/computer/` on the API host. Test enrollment, polling and bundle downloads.
  See [Cloudflare's limitations](https://developers.cloudflare.com/bots/get-started/bot-fight-mode/#limitations).
- **Request body size:** Cloudflare's plan limit (100 MB on Free/Pro) sits
  above `RELAY_MAX_JSON_BODY_BYTES`, so the backend's limit is the one users hit.

## 6. R2 for artifact snapshots and skill bundles (optional)

Two kinds of bytes can live in R2:

- **Artifact snapshots** — generated workspace files (PDFs, decks, spreadsheets
  up to `RELAY_WORKSPACE_ARTIFACT_SNAPSHOT_MAX_BYTES`, 2 MB by default), kept so
  they stay downloadable after the computer that wrote them goes offline. By
  default they live in Postgres.
- **Skill bundles** — the files of every published skill revision. By default
  they live on disk under `<data dir>/skills/objects`, which is the one reason
  the backend would need a volume.

With R2, generated snapshots and skill bundles go to the bucket
(`session-artifacts/…`, `skills/objects/…`). Postgres keeps their keys and
SHA-256 digests. If a generated snapshot upload fails, Relay stores its bytes
in Postgres. Profile images also stay in Postgres.

The scripted deployment in `deploy/deploy.sh` requires R2 because its API and
background worker are separate Railway services. Both use the same bucket.
For an existing volume-backed install, migrate the files below before the
first split release; see [the upgrade steps](../../deploy/README.md#upgrade-from-the-combined-service).

1. Cloudflare → *R2* → create a bucket, e.g. `relay-artifacts`. Keep it
   private — no public access, no custom domain. The backend reads it and
   serves downloads itself, with the same authorization and headers as before.
2. *R2* → *Manage API tokens* → create a token with **Object Read & Write**
   scoped to that bucket only.
3. Railway backend variables:

   | Variable | Value |
   | --- | --- |
   | `RELAY_BLOB_STORE` | `r2` |
   | `RELAY_R2_ACCOUNT_ID` | your Cloudflare account ID |
   | `RELAY_R2_ACCESS_KEY_ID` | the token's access key ID |
   | `RELAY_R2_SECRET_ACCESS_KEY` | the token's secret |
   | `RELAY_R2_BUCKET` | `relay-artifacts` |

   For a bucket in a jurisdiction (EU, FedRAMP), also set `RELAY_R2_ENDPOINT`
   to that jurisdiction's endpoint.

The backend refuses to start if `RELAY_BLOB_STORE=r2` is missing any of these.
New snapshots and skill bundles go to R2 from then on. Deleting a Thread
removes it from Relay immediately and schedules cleanup of
`session-artifacts/<thread>/`. The worker keeps those objects for
`RELAY_ARTIFACT_DELETE_RETENTION_DAYS` after deletion (366 by default, covering
the 365-day monthly backup window below). Set an override on the API service
before configuring its worker so they share the same setting. Keep the window
longer than the oldest database backup you intend to restore. Use Relay’s
cleanup worker to retire those objects, since a bucket lifecycle rule based on
object creation time can expire files still referenced by active Threads.

Keep the R2 configuration enabled while the bucket holds snapshots and skill
bundles that Relay serves.

**Moving existing bytes.** Snapshots already in Postgres keep being served
from there, and skill bundles in the data dir are copied to R2 the first time
they are read. To move everything at once — and be able to detach the volume —
run the backfill in the backend service (Railway → service → *Shell*, or a
one-off deploy command):

```bash
relay migrate-blobs-to-r2 --data-dir /data --dry-run   # counts only
relay migrate-blobs-to-r2 --data-dir /data
```

It uploads each item before clearing its row, so it is safe to interrupt and
re-run; it never deletes files from the data dir. When a run reports `0` for
everything, the volume can be detached.

## 7. Nightly database backups to R2

> **Not deployed yet.** The `relay backup-database` command and the image's
> Postgres client are in place, but no Railway service runs it. The steps
> below describe the intended setup; the cron service's configuration still
> has to be settled before following them.

Postgres is the source of truth for every thread, task, and event. A Railway
cron service on the same image runs `relay backup-database` once a night: it
`pg_dump`s the database into a temporary file, proves the archive is readable
with `pg_restore --list`, and only then uploads it. A failed or truncated dump
uploads nothing.

| Object | Written | Kept (lifecycle rule) |
| --- | --- | --- |
| `daily/relay-<UTC timestamp>.dump` | every run | 30 days |
| `monthly/relay-<UTC timestamp>.dump` | runs on the 1st of the month | 365 days |

1. **Bucket.** Cloudflare → *R2* → create `relay-backups`, private. Under its
   *Settings* → *Object lifecycle rules*, add: prefix `daily/` → delete after
   30 days; prefix `monthly/` → delete after 365 days.
2. **Token.** Create an R2 API token with **Object Read & Write** on
   `relay-backups` only. Keep it separate from the artifact token so the
   backend's everyday credentials cannot touch backups.
3. **Service.** In the Railway project → *New* → *GitHub repo* → this repo
   again. Set `RAILWAY_DOCKERFILE_PATH=backend/Dockerfile` before building.
   In the new service's *Settings*, set the *Custom Start Command* to `relay
   backup-database`, the *Cron Schedule* to `0 3 * * *` (03:00 UTC), and the
   *Restart Policy* to *Never*; clear the pre-deploy command and health check
   if copied from the backend service. Give it no domain.
4. **Variables** on the backup service:

   | Variable | Value |
   | --- | --- |
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
   | `RELAY_BACKUP_R2_BUCKET` | `relay-backups` |
   | `RELAY_R2_ACCOUNT_ID` | your Cloudflare account ID |
   | `RELAY_BACKUP_R2_ACCESS_KEY_ID` | the backup token's access key ID |
   | `RELAY_BACKUP_R2_SECRET_ACCESS_KEY` | the backup token's secret |
   | `PG_CLIENT_MAJOR` | your Postgres major version (image default `18`; match the server) |

   `pg_dump` must be at least the server's major version. Railway passes
   `PG_CLIENT_MAJOR` to the image build, which installs that client from the
   PostgreSQL apt repository; check the server with `select version();` and
   rebuild after a Postgres major upgrade. Without the backup keys the
   command falls back to `RELAY_R2_ACCESS_KEY_ID`/`RELAY_R2_SECRET_ACCESS_KEY`.
5. **First run.** Deploy the service once by hand and check its log for
   `Database backup uploaded` and the object in the bucket.

**Restoring.** Restore into a fresh database first, check it, then repoint
the backend:

```bash
# Download the archive from the R2 dashboard (or any S3 client), then:
createdb relay_restore
pg_restore --no-owner --no-privileges --dbname=relay_restore relay-<timestamp>.dump
# Bring a restore up to the running code's schema before pointing the backend at it:
DATABASE_URL=postgresql://.../relay_restore alembic -c backend/alembic.ini upgrade head
```

To restore over the live database, stop the API and background worker first and
add `--clean --if-exists`. Verify representative archived artifact downloads
before resuming cleanup. If the previous deployment will keep running during a
restore drill, use a separate bucket copy for the restored deployment so the
two workers cannot delete each other's objects. Backups older than the snapshot
cleanup window require a separate copy of the artifact bucket. The window
cannot recover objects already removed before this policy took effect.

## 8. The web UI

The UI is a static export in *direct* mode: the browser loads it from
`app.example.com` and calls `api.example.com` itself — the direct model of
[deployment.md](deployment.md#option-b--direct-on-sibling-subdomains). Do not
put a proxy for `/api` in front of the UI: a proxy reaches the backend through
Cloudflare from its own address, so `CF-Connecting-IP` would name the proxy for
every user and the backend's login rate limit would put them all in one bucket.

Whichever host serves it, the backend needs these variables so the browser may
call the API from the UI's origin with its session cookie:

| Variable | Value |
| --- | --- |
| `RELAY_CORS_ALLOW_ORIGINS` | `https://app.example.com` |
| `RELAY_SESSION_COOKIE_DOMAIN` | `.example.com` |

Sibling subdomains are same-site, so the cookie stays `SameSite=Lax`. The
backend caches the CORS preflight for two hours, so the cross-origin calls do
not pay an extra round trip each.

### Cloudflare Workers (default)

The export is uploaded to Workers static assets and served from every
Cloudflare location, so pages load without a round trip to Railway's region,
and there is no web container to run. A small Worker
([`deploy/workers/worker.js`](../../deploy/workers/worker.js)) runs only when no
file matched: a path with a file suffix is a `404`, anything else is a client
route and gets the app shell — the same line `web/Caddyfile` draws.
[`deploy/workers/_headers`](../../deploy/workers/_headers) carries the security
headers and marks `/_next/static/*` immutable; pages revalidate, so a deploy is
visible immediately.

1. **Build.** `NEXT_PUBLIC_RELAY_API_ORIGIN=https://api.example.com npm run
   build -w web` produces `web/out`. The value is inlined at build time.
   `deploy.sh` builds it in Docker from `web/Dockerfile`'s `build` stage, from
   the release commit, so the remote source never runs on the deploying
   machine.
2. **Publish** the Worker with its assets (direct-upload API, or `wrangler
   deploy` with `assets.directory = "web/out"`, `not_found_handling = "none"`,
   and `worker.js` as `main`). Unchanged files are not uploaded again.
3. **Route.** `app.example.com` needs a proxied DNS record; with none, add
   `AAAA app 100::` (proxied). Then add the Worker route `app.example.com/*`.
   A route answers in front of whatever record is there, so moving from the
   Railway service is zero-downtime: keep its proxied CNAME, add the route,
   and deleting the route is the rollback. Remove the Railway `relay-web`
   service once the checks in section 9 pass.

The section 3 cache rules do not apply to Worker assets, which come from
Cloudflare's asset store rather than the zone cache.

### Railway

To serve the UI from a Railway service instead (`web/Dockerfile`: the export
behind Caddy; `WEB_HOSTING=railway` for `deploy.sh`):

1. **Service.** Create an empty service, keeping the repository root as its
   root directory. Set `RAILWAY_DOCKERFILE_PATH=web/Dockerfile`, then configure
   builder `RAILPACK` with Dockerfile path `web/Dockerfile`, `/healthz` health
   check (60 seconds), one replica,
   restart on failure (10 retries), and no custom start or pre-deploy command.
   Set the API origin below before connecting the GitHub repository. The
   automated script applies `deploy/services/web.json` directly through the
   API; it does not use the deprecated Config-as-code path.
2. **Variable** on the web service:

   | Variable | Value |
   | --- | --- |
   | `NEXT_PUBLIC_RELAY_API_ORIGIN` | `https://api.example.com` |

   It is inlined at build time: the build fails without it, and changing it
   takes a redeploy, not a restart.
3. **Domain.** Add `app.example.com` as the service's custom domain and a
   proxied CNAME in Cloudflare, as in section 1. The UI's origin needs no
   lock — it serves only public static files.
4. **Caching.** The section 3 rules match on path, so they cover both
   hostnames. The web service sends `immutable` for `/_next/static/*` and
   `no-cache` for pages, so a deploy is visible immediately.

## 9. Verify

```bash
# Through the edge: 200
curl -sS -o /dev/null -w '%{http_code}\n' https://api.example.com/api/v1/auth/status
# Directly at Railway: 403
curl -sS -o /dev/null -w '%{http_code}\n' https://<service>.up.railway.app/api/v1/auth/status
# Health check is open on the origin: 200
curl -sS -o /dev/null -w '%{http_code}\n' https://<service>.up.railway.app/healthz
# Use a real static asset path. Repeat the GET after a MISS.
curl -sS -D - -o /dev/null 'https://app.example.com/_next/static/chunks/example.js' \
  | grep -iE 'cache-control|cf-cache-status|cf-ray'
# The API is never cached: BYPASS or DYNAMIC
curl -sSI https://api.example.com/api/v1/auth/status | grep -i cf-cache-status
```

On Workers, `deploy/deploy.sh verify` reports the cache status and edge location
of a static asset. It retries a non-HIT once, then warns if the edge is still cold.

The web UI and its CORS grant:

```bash
# Any client route returns the app shell: 200
curl -sS -o /dev/null -w '%{http_code}\n' https://app.example.com/threads
# A missing asset is not the app shell: 404
curl -sS -o /dev/null -w '%{http_code}\n' https://app.example.com/_next/static/missing.js
# The API allows the UI's origin with credentials
curl -sSI -H 'Origin: https://app.example.com' https://api.example.com/api/v1/auth/status \
  | grep -i '^access-control-allow-'
```

Then sign in at `https://app.example.com`, open a thread with a running agent
and confirm the stream stays live for several minutes, and connect a daemon to
`https://api.example.com`.

## 10. Transactional email: waitlist invites and password resets (optional)

`deploy/deploy.sh` turns the waitlist on (`RELAY_WAITLIST_ENABLED=1`) unless
`deploy/.env` sets it to `0`. That switch only opens the public join; admins can
invite people by email from the console (Invitations / Waitlist → Invite by email)
either way. The backend emails invites and, with the waitlist on, "you're
on the list" confirmations through [Cloudflare Email
Service](https://developers.cloudflare.com/email-service/) (Email Sending is in
beta). It calls the REST API from Railway; no Worker is involved. Without the
three `RELAY_MAIL_*` variables it sends nothing and the admin copies each invite
link instead. The same mailer sends password reset links, so "Forgot password?"
appears on the sign-in screen only once these and `RELAY_PUBLIC_WEB_URL` (or
`RELAY_PUBLIC_BACKEND_URL`) are set; until then an admin
creates a reset link from the user's edit drawer and hands it over.

1. Put the account on the **Workers Paid** plan. Sending to arbitrary
   recipients needs it; it includes 3,000 emails a month, then $0.35 per 1,000.
2. *Compute* → *Email Service* → *Email Sending* → **Onboard Domain**, and pick
   a subdomain such as `mail.get-relay.cc`. Onboarding adds its `cf-bounce` MX,
   SPF, DKIM, and DMARC records; a subdomain keeps this mail's reputation apart
   from any human mail on the apex.
3. Create an API token with **only** the Email Sending send permission. Do not
   reuse `CLOUDFLARE_API_TOKEN`.
4. Set, in `deploy/.env`, then run `deploy/deploy.sh railway`:

   ```bash
   RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID=<account id>
   RELAY_MAIL_CLOUDFLARE_API_TOKEN=<send-only token>
   RELAY_MAIL_FROM=invites@mail.get-relay.cc
   ```

   The deploy and the backend both refuse a partial set. `deploy/.env` is
   sourced by bash, so a display name must be quoted
   (`RELAY_MAIL_FROM="Relay <invites@mail.get-relay.cc>"`); unquoted, the `<`
   and `>` are shell redirections and the deploy stops. Cloudflare documents
   only the bare form, so prefer it. `deploy/deploy.sh mail` (also part of
   `verify`) checks that the token is active and the sender sits in the zone;
   onboarding and the send permission show only on a real send. To turn email
   off, set the three keys empty — deleting the lines leaves Railway's values
   as they are.
5. Invite one entry whose address is a verified destination in the account,
   confirm the admin list shows **sent**, then invite in small batches: new
   accounts start with a conservative daily quota that grows with reputation.

Tunables: `RELAY_WAITLIST_INVITE_TTL_DAYS` (14), `RELAY_WAITLIST_MAX_WAITING`
(10000), `RELAY_WAITLIST_RATE_LIMIT_ATTEMPTS` / `_WINDOW_SECONDS` (5 per 600),
and `RELAY_WAITLIST_CONFIRMATION_EMAIL=0` to stop confirmations if the form is
abused to mail strangers. Password reset: `RELAY_PASSWORD_RESET_TTL_MINUTES`
(30, bounded 5–1440), `RELAY_PASSWORD_RESET_COOLDOWN_SECONDS` (60) and
`RELAY_PASSWORD_RESET_MAX_PER_HOUR` (5) per account, and
`RELAY_PASSWORD_RESET_RATE_LIMIT_ATTEMPTS` / `_WINDOW_SECONDS` (5 per 900) per
IP.
