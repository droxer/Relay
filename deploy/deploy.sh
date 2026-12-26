#!/usr/bin/env bash
# Provision and deploy Relay on Railway behind Cloudflare.
#
#   deploy/deploy.sh up          railway → cloudflare → deploy services and UI → verify
#   deploy/deploy.sh update [--full|--web|--backend]  release changed services → verify
#   deploy/deploy.sh config      apply variables and redeploy the currently running commits
#   deploy/deploy.sh railway     project, Postgres, services, variables, domains
#   deploy/deploy.sh cloudflare  DNS, TLS, origin-lock header, cache, speed settings
#   deploy/deploy.sh verify      check the live hostnames (and email, as `mail` does)
#   deploy/deploy.sh mail        check the invite email settings against Cloudflare
#   deploy/deploy.sh agent-ids   inspect the backend's startup Computer ID migration status
#   deploy/deploy.sh status      check every service's deployment and probe the hostnames
#   deploy/deploy.sh restart [service ...]
#                                restart the app services (or the named ones:
#                                backend, worker, web, postgres); redeploy the
#                                same build if a restart is refused or does not recover
#   deploy/deploy.sh region      move Postgres and the services to RAILWAY_REGION
#                                (offline for minutes; back up first)
#
# Every step is idempotent: re-running converges instead of duplicating.
# Configuration comes from deploy/.env or deploy/config.env (or $DEPLOY_CONFIG).
# See deploy/README.md.
set -euo pipefail

DEPLOY_DIR=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib/common.sh
. "$DEPLOY_DIR/lib/common.sh"
# shellcheck source=lib/railway.sh
. "$DEPLOY_DIR/lib/railway.sh"
# shellcheck source=lib/cloudflare.sh
. "$DEPLOY_DIR/lib/cloudflare.sh"
# shellcheck source=lib/workers.sh
. "$DEPLOY_DIR/lib/workers.sh"
# shellcheck source=lib/daemon-ingest.sh
. "$DEPLOY_DIR/lib/daemon-ingest.sh"
# shellcheck source=lib/verify.sh
. "$DEPLOY_DIR/lib/verify.sh"
# shellcheck source=lib/health.sh
. "$DEPLOY_DIR/lib/health.sh"

# shellcheck source=lib/release.sh
. "$DEPLOY_DIR/lib/release.sh"
# shellcheck source=lib/image.sh
. "$DEPLOY_DIR/lib/image.sh"

usage() {
  sed -n '2,/^set -/p' "$0" | sed '$d; s/^# \{0,1\}//'
}

# $DEPLOY_CONFIG, else deploy/.env, else deploy/config.env (both git-ignored).
config_path() {
  if [ -n "${DEPLOY_CONFIG:-}" ]; then
    printf '%s' "$DEPLOY_CONFIG"
  elif [ -f "$DEPLOY_DIR/.env" ]; then
    printf '%s' "$DEPLOY_DIR/.env"
  else
    printf '%s' "$DEPLOY_DIR/config.env"
  fi
}

# Looks up the context and the app services; `railway` creates them. The web
# service exists only when Railway hosts the UI (WEB_HOSTING=railway).
resolve_services() {
  railway_resolve_context existing
  BACKEND_ID=$(railway_service_id "$BACKEND_SERVICE")
  [ -n "$BACKEND_ID" ] || die "service $BACKEND_SERVICE not found — run 'deploy.sh railway' first"
  workers_enabled && return
  WEB_ID=$(railway_service_id "$WEB_SERVICE")
  [ -n "$WEB_ID" ] || die "service $WEB_SERVICE not found — run 'deploy.sh railway' first"
}

# Settings shared by provisioning and upgrades. Give each process time to
# finish store writes on shutdown; preserve any longer configured grace.
backend_process_variables() {
  jq -c '{
    RELAY_BACKGROUND_MODE: "external",
    RAILWAY_DEPLOYMENT_DRAINING_SECONDS: (
      (.RAILWAY_DEPLOYMENT_DRAINING_SECONDS | tonumber? // 35)
      | if . < 35 then 35 else ceil end | tostring
    )
  }' <<<"$1"
}

web_variables() {
  jq -nc --arg api "$API_ORIGIN" --arg web "$WEB_ORIGIN" \
    --arg channels "${RELAY_CHANNELS_ENABLED:-0}" --arg build "${RELEASE_COMMIT:-}" \
    '{NEXT_PUBLIC_RELAY_API_ORIGIN: $api, NEXT_PUBLIC_RELAY_SITE_URL: $web, NEXT_PUBLIC_RELAY_CHANNELS_ENABLED: $channels}
      + (if $build == "" then {} else {RELAY_BUILD_ID: $build} end)'
}

configure_web_variables() {
  railway_upsert_variables "$WEB_ID" "$(web_variables)"
}

# Reference the API's effective variables so custom scheduler settings, mail,
# database credentials and R2 settings stay consistent without copying secrets.
# Platform variables and listener settings belong to each service separately.
worker_variables() {
  local backend=$1 current=$2
  jq -nc --arg service "$BACKEND_SERVICE" --argjson backend "$backend" \
    --argjson processes "$(backend_process_variables "$current")" '
    ($backend | to_entries
      | map(select((.key | startswith("RAILWAY_") | not) and .key != "PORT" and .key != "HOST"))
      | map({key: .key, value: ("${{" + $service + "." + .key + "}}")})
      | from_entries) + $processes'
}

configure_worker_service() {
  configure_shared_backend_service "$WORKER_SERVICE" worker
  WORKER_ID=$(railway_service_id "$WORKER_SERVICE")
}

configure_shared_backend_service() {
  local service=$1 profile=$2 overrides=${3:-'{}'} id backend current name variables
  railway_ensure_service "$service" "$profile"
  id=$(railway_service_id "$service")
  backend=$(railway_variables "$BACKEND_ID")
  current=$(railway_variables "$id")
  variables=$(worker_variables "$backend" "$current" | jq -c --argjson overrides "$overrides" '. + $overrides')
  railway_upsert_variables "$id" "$variables"
  # A reference to a variable the API no longer has resolves to an empty
  # string; drop it so the service's settings keep matching the API's.
  for name in $(jq -r --arg service "$BACKEND_SERVICE" --argjson managed "$variables" '
      to_entries[]
      | .key as $key
      | select(.value == ("${{" + $service + "." + $key + "}}") and ($managed | has($key) | not))
      | $key' <<<"$current"); do
    railway_delete_variable "$id" "$name"
    info "removed $name from $service ($BACKEND_SERVICE no longer sets it)"
  done
  info "$service variables reference $BACKEND_SERVICE; shared storage is R2"
}

# Mail keys left in Railway after the config turned email off. An empty key
# set (RELAY_MAIL_FROM= …) is the explicit off; keys merely missing from the
# config are left alone, since they may have been set in Railway by hand.
reconcile_mail_variables() {
  local current name
  current=$(railway_variables "$BACKEND_ID")
  if mail_disabled_explicitly; then
    for name in $MAIL_KEYS; do
      jq -e --arg n "$name" 'has($n)' >/dev/null <<<"$current" || continue
      railway_delete_variable "$BACKEND_ID" "$name"
      info "removed $name from $BACKEND_SERVICE (the config turns email off)"
    done
  elif ! mail_enabled && jq -e 'has("RELAY_MAIL_FROM")' >/dev/null <<<"$current"; then
    info "$BACKEND_SERVICE keeps RELAY_MAIL_* set outside the config; set them empty here to remove them"
  fi
}

# The backend variables from deployment.md § 1 and deployment-cloudflare.md
# § 2, 6 and 8. Secrets are generated once and then left alone, so a re-run
# never rotates them; set them in deploy/.env to rotate deliberately.
backend_variables() {
  local current=$1 edge_secret admin_token
  edge_secret=${RELAY_EDGE_SECRET:-$(jq -r '.RELAY_EDGE_SECRET // empty' <<<"$current")}
  [ -n "$edge_secret" ] || edge_secret=$(random_secret)
  admin_token=${RELAY_ADMIN_TOKEN:-$(jq -r '.RELAY_ADMIN_TOKEN // empty' <<<"$current")}
  if [ -z "$admin_token" ]; then
    admin_token=$(random_secret)
    printf '\n    RELAY_ADMIN_TOKEN (shown once; it seeds the admin token on first boot):\n    %s\n\n' "$admin_token" >&2
  fi
  jq -c \
    --argjson processes "$(backend_process_variables "$current")" \
    --arg db "\${{${POSTGRES_SERVICE}.DATABASE_URL}}" \
    --arg api "$API_ORIGIN" --arg web "$WEB_ORIGIN" --arg cookie "$COOKIE_DOMAIN" \
    --arg edge "$edge_secret" --arg admin "$admin_token" \
    --arg pg "${PG_CLIENT_MAJOR:-}" \
    --arg r2_account "${RELAY_R2_ACCOUNT_ID:-}" --arg r2_key "${RELAY_R2_ACCESS_KEY_ID:-}" \
    --arg r2_secret "${RELAY_R2_SECRET_ACCESS_KEY:-}" --arg r2_bucket "${RELAY_R2_BUCKET:-}" \
    --arg waitlist "${RELAY_WAITLIST_ENABLED:-1}" \
    --arg mail_account "${RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID:-}" \
    --arg mail_token "${RELAY_MAIL_CLOUDFLARE_API_TOKEN:-}" --arg mail_from "${RELAY_MAIL_FROM:-}" '
    {
      DATABASE_URL: $db,
      RELAY_PUBLIC_BACKEND_URL: $api,
      RELAY_PUBLIC_WEB_URL: $web,
      RELAY_CORS_ALLOW_ORIGINS: $web,
      RELAY_SESSION_COOKIE_DOMAIN: $cookie,
      RELAY_FORCE_SECURE_COOKIES: "1",
      RELAY_EDGE_SECRET: $edge,
      RELAY_CLIENT_IP_HEADER: "CF-Connecting-IP",
      RELAY_ADMIN_TOKEN: $admin,
      RELAY_WAITLIST_ENABLED: $waitlist,
      # A hosted deploy has no host that can boot BoxLite; its cloud computers
      # are Fly Machines. BoxLite stays the local-development stand-in.
      RELAY_MANAGED_NODE_PROVIDER: "fly-machines"
    }
    + $processes
    + (if env.RELAY_CHANNELS_ENABLED == "1" then
         if (.RELAY_CHAT_SECRET_KEY // "") != "" then {RELAY_CHANNELS_ENABLED: "1"}
         elif (env.RELAY_CHAT_SECRET_KEY // "") != "" then
           {RELAY_CHANNELS_ENABLED: "1", RELAY_CHAT_SECRET_KEY: env.RELAY_CHAT_SECRET_KEY}
         else error("Channels require RELAY_CHAT_SECRET_KEY on the backend or in the deploy config") end
       elif env.RELAY_CHANNELS_ENABLED == "0" then {RELAY_CHANNELS_ENABLED: "0"}
       else {} end)
    + (env | with_entries(select(
        (.key | test("^RELAY_CONNECTIONS_(GMAIL|GITHUB)_(CLIENT_ID|CLIENT_SECRET|CALLBACK_URL)$"))
        and .value != ""
      )))
    + (if (.RELAY_CONNECTIONS_ENCRYPTION_KEY // "" | test("[^[:space:]]")) then {}
       elif (env.RELAY_CONNECTIONS_ENCRYPTION_KEY // "" | test("[^[:space:]]")) then
         {RELAY_CONNECTIONS_ENCRYPTION_KEY: env.RELAY_CONNECTIONS_ENCRYPTION_KEY}
       elif (env.RELAY_CONNECTIONS_GMAIL_CLIENT_ID // "") != "" or
            (env.RELAY_CONNECTIONS_GITHUB_CLIENT_ID // "") != "" then
         error("Connections require RELAY_CONNECTIONS_ENCRYPTION_KEY on the backend or in the deploy config")
       else {} end)
    + (if $pg != "" then {PG_CLIENT_MAJOR: $pg} else {} end)
    + (if $r2_bucket != "" then {
        RELAY_BLOB_STORE: "r2",
        RELAY_R2_ACCOUNT_ID: $r2_account,
        RELAY_R2_ACCESS_KEY_ID: $r2_key,
        RELAY_R2_SECRET_ACCESS_KEY: $r2_secret,
        RELAY_R2_BUCKET: $r2_bucket
      } else {} end)
    + (if $mail_from != "" then {
        RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID: $mail_account,
        RELAY_MAIL_CLOUDFLARE_API_TOKEN: $mail_token,
        RELAY_MAIL_FROM: $mail_from
      } else {} end)' <<<"$current"
}

configure_backend_variables() {
  local current variables
  current=$(railway_variables "$BACKEND_ID") || return 1
  variables=$(backend_variables "$current") || return 1
  railway_upsert_variables "$BACKEND_ID" "$variables"
}

sync_variables() {
  local id=$1 current=$2 desired=$3 changes
  changes=$(jq -c --argjson current "$current" '
    with_entries(select(.value != $current[.key]))' <<<"$desired")
  [ "$changes" != '{}' ] || return 0
  railway_upsert_variables "$id" "$changes"
}

phase_config() {
  local service id current desired shared references
  local -a services=("$WORKER_SERVICE") ids=()
  resolve_services
  daemon_ingest_enabled && services+=("$DAEMON_INGEST_SERVICE")
  for service in "${services[@]}"; do
    id=$(railway_service_id "$service")
    [ -n "$id" ] || die "service $service not found — run 'deploy.sh up' first"
    ids+=("$id")
  done

  # Resolve every serving commit before writing variables. Never fall back
  # to a branch head or a configured release SHA during a config change.
  local -a targets=("$BACKEND_SERVICE" "${services[@]}") target_ids=("$BACKEND_ID" "${ids[@]}") commits=()
  local index deployments commit deployment serving
  if ! workers_enabled; then
    targets+=("$WEB_SERVICE")
    target_ids+=("$WEB_ID")
  fi
  for index in "${!targets[@]}"; do
    service=${targets[$index]}
    id=${target_ids[$index]}
    deployments=$(railway_deployments "$id")
    serving=$(railway_serving_deployment "$deployments")
    commit=$(jq -r '.commit // empty' <<<"$serving")
    if [ -z "$commit" ] && [ -n "${RELAY_BACKEND_IMAGE_REPO:-}" ] && [ "$service" != "$WEB_SERVICE" ]; then
      commit=$(jq -r '.image // empty' <<<"$serving")
      [[ "$commit" = "$RELAY_BACKEND_IMAGE_REPO"@sha256:* && "${commit##*@}" =~ ^sha256:[0-9a-f]{64}$ ]] \
        || die "cannot identify the running image digest for $service"
    else
      [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "cannot identify the running commit for $service; run 'deploy.sh up' first"
    fi
    commits+=("$commit")
  done

  current=$(railway_variables "$BACKEND_ID")
  desired=$(backend_variables "$current")
  # Railway deletes can trigger deployments. Empty mail values also disable mail.
  if mail_disabled_explicitly; then
    desired=$(jq -c --arg keys "$MAIL_KEYS" '
      . + ($keys | split(" ") | map({key: ., value: ""}) | from_entries)' <<<"$desired")
  fi
  sync_variables "$BACKEND_ID" "$current" "$desired"
  # Include settings managed directly on Railway, just as provisioning does.
  shared=$(jq -c --argjson desired "$desired" '. + $desired' <<<"$current")
  for index in "${!ids[@]}"; do
    id=${ids[$index]}
    current=$(railway_variables "$id")
    references=$(worker_variables "$shared" "$current")
    if daemon_ingest_enabled && [ "${services[$index]}" = "$DAEMON_INGEST_SERVICE" ]; then
      references=$(jq -c --argjson overrides "$(daemon_ingest_overrides)" \
        'delpaths($overrides | keys | map([.]))' <<<"$references")
    fi
    sync_variables "$id" "$current" "$references"
  done
  if ! workers_enabled; then
    current=$(railway_variables "$WEB_ID")
    desired=$(web_variables)
    sync_variables "$WEB_ID" "$current" "$desired"
  fi
  # Reapply even after a partial failure left the saved variables unchanged.
  for index in "${!targets[@]}"; do
    service=${targets[$index]}
    id=${target_ids[$index]}
    commit=${commits[$index]}
    info "Applying configuration to $service at $commit"
    if [[ "$commit" = *@sha256:* ]]; then
      deployment=$(railway_deploy_image "$service" "$id" "$commit")
    else
      deployment=$(railway_deploy_commit "$service" "$id" "$commit")
    fi
    railway_wait_deployment "$service" "$id" "$deployment" || die "config deployment failed for $service"
    health_wait_probe "$service" || die "$service did not become healthy after config deployment"
  done
  log "Railway configuration applied"
}

phase_railway() {
  require_r2_storage
  log "Railway: project $RAILWAY_PROJECT_NAME / $RAILWAY_ENVIRONMENT"
  railway_resolve_context
  railway_ensure_postgres
  railway_ensure_service "$BACKEND_SERVICE" backend
  BACKEND_ID=$(railway_service_id "$BACKEND_SERVICE")
  configure_backend_variables
  reconcile_mail_variables
  info "backend variables set"
  configure_worker_service
  configure_daemon_ingest_service
  if workers_enabled; then
    info "the web UI is a Cloudflare Worker (WEB_HOSTING=workers); no Railway web service"
    if [ -n "$(railway_service_id "$WEB_SERVICE")" ]; then
      info "$WEB_SERVICE is unused now; delete it in Railway once 'deploy.sh verify' passes"
    fi
  else
    railway_ensure_service "$WEB_SERVICE" web
    WEB_ID=$(railway_service_id "$WEB_SERVICE")
    configure_web_variables
    info "web variables set"
  fi
  info "R2 holds skill bundles and artifact snapshots; existing volumes are left attached"

  railway_ensure_custom_domain "$BACKEND_ID" "$API_DOMAIN"
  workers_enabled || railway_ensure_custom_domain "$WEB_ID" "$WEB_DOMAIN"
}

# cloudflare_dns <zone-id> <service-id> <domain> [dns-only]
cloudflare_dns() {
  local records count i
  records=$(railway_domain_dns_records "$2" "$3")
  if [ "${4:-}" = dns-only ]; then
    records=$(jq -c 'map(.proxied = false)' <<<"$records")
  fi
  count=$(jq length <<<"$records")
  if [ "$count" -eq 0 ]; then
    warn "Railway has not published DNS records for $3 yet; re-run 'deploy.sh cloudflare' in a minute"
    return
  fi
  i=0
  while [ "$i" -lt "$count" ]; do
    cf_ensure_record "$1" "$(jq -c ".[$i]" <<<"$records")"
    i=$((i + 1))
  done
}

phase_cloudflare() {
  log "Cloudflare: zone $CLOUDFLARE_ZONE"
  resolve_services
  local zone secret ingest_id
  zone=$(cf_zone_id)
  cloudflare_dns "$zone" "$BACKEND_ID" "$API_DOMAIN"
  if daemon_ingest_enabled; then
    ingest_id=$(railway_service_id "$DAEMON_INGEST_SERVICE")
    [ -n "$ingest_id" ] || die "service $DAEMON_INGEST_SERVICE not found — run 'deploy.sh railway' first"
    cloudflare_dns "$zone" "$ingest_id" "$DAEMON_INGEST_DOMAIN" dns-only
  else
    # The route can outlive the Railway service.
    remove_daemon_ingest_route "$zone"
  fi
  if workers_enabled; then
    cf_ensure_worker_host "$zone" "$WEB_DOMAIN"
  else
    cloudflare_dns "$zone" "$WEB_ID" "$WEB_DOMAIN"
  fi
  cf_zone_setting "$zone" ssl strict
  cf_zone_setting "$zone" always_use_https on
  cf_performance_settings "$zone"

  # The backend accepts every secret in its comma-separated list; the edge
  # sends the newest (last), which is how a rotation is staged.
  secret=$(railway_variables "$BACKEND_ID" | jq -r '.RELAY_EDGE_SECRET // empty')
  [ -n "$secret" ] || die "the backend has no RELAY_EDGE_SECRET — run 'deploy.sh railway' first"
  local latest
  latest=$(printf '%s' "${secret##*,}" | tr -d '[:space:]')
  [ -n "$latest" ] || die "the newest edge secret is empty"
  if [ "$1" = cloudflare ] && daemon_ingest_enabled && [[ "$secret" = *,* ]]; then
    rotate_daemon_ingest_secret "$zone" "$latest"
  fi
  cf_upsert_phase_rules "$zone" http_request_late_transform "$(cf_edge_secret_rule "$latest")"
  cf_upsert_phase_rules "$zone" http_request_cache_settings "$(cf_cache_rules)"
}

# The worker sends Automation reports. A code-only update preserves Railway
# variables, including missing references on workers provisioned before Channels.
verify_worker_channels() {
  local backend worker_settings
  backend=$(railway_variables "$BACKEND_ID" rendered) || return 1
  jq -e '(.RELAY_CHANNELS_ENABLED // "0") | ascii_downcase | IN("1","true","yes","on")' <<<"$backend" >/dev/null || return 0
  worker_settings=$(railway_variables "$WORKER_ID" rendered) || return 1
  printf '%s\n' "$backend" "$worker_settings" | jq -se '
    (.[1].RELAY_CHANNELS_ENABLED // "0" | ascii_downcase | IN("1","true","yes","on")) and
    (.[0].RELAY_CHAT_SECRET_KEY // "" | length > 0) and
    (.[0].RELAY_CHAT_SECRET_KEY == .[1].RELAY_CHAT_SECRET_KEY)
  ' >/dev/null || die "Channels require matching RELAY_CHANNELS_ENABLED and RELAY_CHAT_SECRET_KEY on $WORKER_SERVICE. Run deploy.sh config before update."
}

phase_release() (
  local release_mode=$1 scope=${2:---full} started=$SECONDS stage=$SECONDS
  local run_web=true run_backend=true web_route_ready=false ingest_route_ready=true
  local api_live= worker_live= web_live= ingest_live=disabled instance live route
  local receipt_dir receipt next_receipt backend_inputs web_inputs release_image=
  local service_snapshot= zone_snapshot= release_preflight=false
  log "Release: $GITHUB_REPO@$GITHUB_BRANCH"
  local postgres_id service_id service_repo name release_workspace
  local -a app_services=("$BACKEND_SERVICE" "$WORKER_SERVICE" "$WEB_SERVICE")
  RELEASE_COMMIT=$(railway_release_commit)
  info "release commit $RELEASE_COMMIT (GitHub source; local edits are not uploaded)"
  release_workspace=$(mktemp -d)
  trap 'rm -rf "$release_workspace"' EXIT
  local RELEASE_SOURCE="$release_workspace/source.git" INGEST_WORKER_SOURCE=
  if daemon_ingest_enabled; then
    INGEST_WORKER_SOURCE="$release_workspace/daemon-ingest.js"
    app_services+=("$DAEMON_INGEST_SERVICE")
  fi
  railway_resolve_context existing
  service_snapshot=$(railway_services)
  # Collect name/ID pairs for trigger removal after every preflight passes.
  set --
  for name in "${app_services[@]}"; do
    service_id=$(railway_service_id "$name")
    if [ -z "$service_id" ]; then
      # A rollback web service is optional when Cloudflare serves the UI.
      if workers_enabled && [ "$name" = "$WEB_SERVICE" ]; then continue; fi
      die "service $name not found — run 'deploy.sh up' first"
    fi
    set -- "$@" "$name" "$service_id"
    instance=$(railway_instance "$service_id")
    service_repo=$(jq -r '.source.repo // empty' <<<"$instance")
    live=$(jq -r '.latestDeployment | select(.status == "SUCCESS") | .id // empty' <<<"$instance")
    case $name in
      "$BACKEND_SERVICE") BACKEND_ID=$service_id; api_live=$live ;;
      "$WORKER_SERVICE") WORKER_ID=$service_id; worker_live=$live ;;
      "$DAEMON_INGEST_SERVICE") DAEMON_INGEST_ID=$service_id; ingest_live=$live ;;
      "$WEB_SERVICE") WEB_ID=$service_id; web_live=$live ;;
    esac
    check_image_source "$name" "$instance"
    [ -z "$service_repo" ] || [ "$service_repo" = "$GITHUB_REPO" ] \
      || die "$name is connected to $service_repo, expected $GITHUB_REPO"
  done
  postgres_id=$(railway_service_id "$POSTGRES_SERVICE")
  [ -n "$postgres_id" ] || die "service $POSTGRES_SERVICE not found — run 'deploy.sh railway' first"
  if workers_enabled || daemon_ingest_enabled; then
    local zone
    zone_snapshot=$(cf GET "/zones?name=$CLOUDFLARE_ZONE")
    zone=$(cf_zone_id)
    if workers_enabled; then
      route=$(cf_check_worker_route "$zone" "$WEB_DOMAIN/*" "$WORKERS_SCRIPT")
      if [ "$(jq -r '.script // empty' <<<"$route")" = "$WORKERS_SCRIPT" ]; then web_route_ready=true; fi
      web_live=''
    fi
    if daemon_ingest_enabled; then
      route=$(cf_check_worker_route "$zone" "$(daemon_ingest_worker_route)" "$DAEMON_INGEST_WORKER")
      if [ "$(jq -r '.script // empty' <<<"$route")" != "$DAEMON_INGEST_WORKER" ]; then ingest_route_ready=false; fi
    fi
  fi
  if [ "$release_mode" = update ]; then verify_worker_channels; fi
  elapsed Preflight "$stage"
  stage=$SECONDS
  railway_validate_release
  release_plan
  elapsed "Source and release plan" "$stage"
  stage=$SECONDS
  # Disable every target before any build starts.
  while [ "$#" -gt 0 ]; do
    railway_disable_autodeploy "$2" || die "could not disable autodeploy for $1"
    shift 2
  done
  railway_wait_deployment "$POSTGRES_SERVICE" "$postgres_id"
  release_preflight=true
  elapsed "Triggers and database" "$stage"
  if workers_enabled; then
    release_backend_and_worker
  else
    release_backend_and_web_service
  fi
  stage=$SECONDS
  phase_verify "$release_mode" resolved
  elapsed Verification "$stage"
  save_release
  elapsed Total "$started"
)

release_backend_and_worker() {
  local stage=$SECONDS build=$release_workspace
  if $run_web; then
    require_cmd docker python3
    info "building the web export locally before publishing"
    workers_build_export "$build/out" "$build/runtime"
    elapsed "Web export" "$stage"
  fi
  if $run_backend; then
    prepare_backend_image
    stage=$SECONDS
    api_live=$(railway_deploy_service "$BACKEND_SERVICE" "$BACKEND_ID")
    railway_wait_deployment "$BACKEND_SERVICE" "$BACKEND_ID" "$api_live" \
      || die "backend deployment failed for commit $RELEASE_COMMIT ($api_live); the web UI was not published"
    elapsed "$BACKEND_SERVICE" "$stage"
    release_dependents || die "dependent deployment failed; the web UI was not published"
    stage=$SECONDS
    release_daemon_ingest
    if daemon_ingest_enabled; then elapsed "Ingest probes and publication" "$stage"; fi
  fi
  if $run_web; then
    stage=$SECONDS
    workers_publish "$(cf_zone_id)" "$build/out" "$build/runtime"
    web_live=$RELEASE_COMMIT
    elapsed "Web publication" "$stage"
  fi
}

release_backend_and_web_service() {
  local failures=0 stage=$SECONDS web_start=$SECONDS
  if $run_backend; then
    prepare_backend_image
    stage=$SECONDS
    api_live=$(railway_deploy_service "$BACKEND_SERVICE" "$BACKEND_ID")
  fi
  if $run_web; then
    web_start=$SECONDS
    configure_web_variables
    web_live=$(railway_deploy_service "$WEB_SERVICE" "$WEB_ID")
  fi
  if $run_backend; then
    if railway_wait_deployment "$BACKEND_SERVICE" "$BACKEND_ID" "$api_live"; then
      elapsed "$BACKEND_SERVICE" "$stage"
      if ! release_dependents; then failures=$((failures + 1)); fi
    else
      failures=$((failures + 1))
      warn "$WORKER_SERVICE was not deployed because the API migration/deployment failed"
    fi
  fi
  if $run_web; then
    if ! railway_wait_deployment "$WEB_SERVICE" "$WEB_ID" "$web_live"; then failures=$((failures + 1)); fi
    elapsed "$WEB_SERVICE (observed)" "$web_start"
  fi
  [ "$failures" -eq 0 ] || die "$failures service deployment(s) failed for commit $RELEASE_COMMIT"
  if $run_backend; then release_daemon_ingest; fi
}

# Moving Postgres migrates its volume offline, so this is never part of `up`:
# it runs only when asked by name and confirmed with the target region.
phase_region() {
  local name id
  log "Region: moving services to $RAILWAY_REGION"
  [ "${CONFIRM_REGION_MOVE:-}" = "$RAILWAY_REGION" ] ||
    die "moving $POSTGRES_SERVICE takes the API offline while its volume migrates; back it up first (README: Moving region), then re-run with CONFIRM_REGION_MOVE=$RAILWAY_REGION"
  railway_resolve_context
  # The database first: a failed move stops before the backend follows it.
  local -a services=("$POSTGRES_SERVICE" "$BACKEND_SERVICE" "$WORKER_SERVICE" "$WEB_SERVICE")
  daemon_ingest_enabled && services+=("$DAEMON_INGEST_SERVICE")
  for name in "${services[@]}"; do
    id=$(railway_service_id "$name")
    if [ -z "$id" ]; then
      info "no $name service; skipped"
      continue
    fi
    railway_move_service "$name" "$id" || die "$name did not come up in $RAILWAY_REGION; later services were not moved"
  done
  info "every service runs in $RAILWAY_REGION; run 'deploy.sh verify'"
}

phase_verify() {
  if [ "${2:-}" != resolved ]; then resolve_services; fi
  if [ "${1:-}" = update ]; then
    local variables RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID RELAY_MAIL_CLOUDFLARE_API_TOKEN RELAY_MAIL_FROM
    variables=$(railway_variables "$BACKEND_ID" rendered)
    RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID=$(jq -r '.RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID // empty' <<<"$variables")
    RELAY_MAIL_CLOUDFLARE_API_TOKEN=$(jq -r '.RELAY_MAIL_CLOUDFLARE_API_TOKEN // empty' <<<"$variables")
    RELAY_MAIL_FROM=$(jq -r '.RELAY_MAIL_FROM // empty' <<<"$variables")
    validate_mail
  fi
  verify_deployment "$BACKEND_ID"
}

phase_mail() {
  log "Checking invite email settings"
  verify_mail
  [ "$VERIFY_FAILURES" -eq 0 ] || die "$VERIFY_FAILURES email check(s) failed"
  log "Email settings look right; confirm delivery by inviting a verified address"
}

phase_agent_ids() {
  log "Agent Computer IDs: startup migration status"
  railway_resolve_context existing
  local backend_id
  backend_id=$(railway_service_id "$BACKEND_SERVICE")
  [ -n "$backend_id" ] || die "service $BACKEND_SERVICE not found — run 'deploy.sh railway' first"
  railway_agent_computer_id_status "$backend_id"
}

main() {
  local command=${1:-}
  case $command in
    up | update | config | railway | cloudflare | verify | mail | region | agent-ids | status | restart) ;;
    -h | --help | help | "")
      usage
      [ -n "$command" ] || exit 2
      exit 0
      ;;
    *)
      usage >&2
      die "unknown command: $command"
      ;;
  esac
  require_cmd curl jq openssl
  load_config "$(config_path)"
  validate_config "$command"

  case $command in
    up | update)
      if [ "$command" = up ]; then
        phase_railway
        phase_cloudflare up
      fi
      local scope=--full
      if [ "$command" = update ]; then
        [ "$#" -le 2 ] || die "update takes at most one scope"
        scope=${2:-auto}
        case $scope in auto|--full|--web|--backend) ;; *) die "unknown update scope: $scope" ;; esac
      fi
      phase_release "$command" "$scope"
      ;;
    config) phase_config ;;
    railway) phase_railway ;;
    cloudflare) phase_cloudflare cloudflare ;;
    verify) phase_verify ;;
    mail) phase_mail ;;
    region) phase_region ;;
    agent-ids) phase_agent_ids ;;
    status) phase_status ;;
    restart) phase_restart "${@:2}" ;;
  esac
}

main "$@"
