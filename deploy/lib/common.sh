# Shared helpers for deploy.sh: logging, configuration, and secrets.
# Sourced, never executed. Written for bash 3.2 (macOS) as well as bash 5.

log() { printf '\033[1m==>\033[0m %s\n' "$*" >&2; }
info() { printf '    %s\n' "$*" >&2; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[31merror:\033[0m %s\n' "$*" >&2
  exit 1
}

require_cmd() {
  local cmd
  for cmd in "$@"; do
    command -v "$cmd" >/dev/null 2>&1 || die "missing required command: $cmd"
  done
}

# Load deploy/.env (or the file named by DEPLOY_CONFIG) and apply defaults.
load_config() {
  local file=$1
  [ -f "$file" ] || die "config not found: $file — copy deploy/config.example.env to it and fill it in"
  set -a
  # shellcheck disable=SC1090
  . "$file"
  set +a

  : "${RAILWAY_API_URL:=https://backboard.railway.com/graphql/v2}"
  : "${CLOUDFLARE_API_URL:=https://api.cloudflare.com/client/v4}"
  : "${RAILWAY_PROJECT_NAME:=relay}"
  : "${RAILWAY_ENVIRONMENT:=production}"
  : "${GITHUB_REPO:=droxer/Relay}"
  : "${GITHUB_BRANCH:=main}"
  : "${BACKEND_SERVICE:=relay-backend}"
  : "${WORKER_SERVICE:=relay-worker}"
  : "${DAEMON_INGEST_SERVICE:=relay-daemon-ingest}"
  : "${DAEMON_INGEST_WORKER:=relay-daemon-ingest}"
  : "${DAEMON_INGEST_DOMAIN:=}"
  : "${WEB_SERVICE:=relay-web}"
  : "${WEB_HOSTING:=workers}"
  : "${WORKERS_SCRIPT:=relay-web}"
  : "${POSTGRES_SERVICE:=Postgres}"
  : "${RAILWAY_REGION:=asia-southeast1-eqsg3a}"
  : "${CLOUDFLARE_ZONE:=get-relay.cc}"
  : "${WEB_DOMAIN:=get-relay.cc}"
  : "${API_DOMAIN:=api.get-relay.cc}"
  : "${COOKIE_DOMAIN:=.${CLOUDFLARE_ZONE}}"
  : "${DEPLOY_TIMEOUT_SECONDS:=1200}"
  : "${DEPLOY_POLL_SECONDS:=10}"
  : "${RESTART_HEALTH_SECONDS:=120}"
  WEB_ORIGIN="https://${WEB_DOMAIN}"
  API_ORIGIN="https://${API_DOMAIN}"
  DAEMON_INGEST_ORIGIN="https://${DAEMON_INGEST_DOMAIN}"
}

daemon_ingest_enabled() {
  [ -n "${DAEMON_INGEST_DOMAIN:-}" ]
}

validate_config() {
  [ -n "${RAILWAY_API_TOKEN:-}" ] || die "RAILWAY_API_TOKEN is required (an account or workspace token, not a project token)"
  [ "${1:-}" = config ] || [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || die "CLOUDFLARE_API_TOKEN is required"
  validate_hostname "$CLOUDFLARE_ZONE" CLOUDFLARE_ZONE
  validate_hostname "$WEB_DOMAIN" WEB_DOMAIN
  validate_hostname "$API_DOMAIN" API_DOMAIN
  in_zone "$WEB_DOMAIN" || die "WEB_DOMAIN ($WEB_DOMAIN) is not inside CLOUDFLARE_ZONE ($CLOUDFLARE_ZONE)"
  in_zone "$API_DOMAIN" || die "API_DOMAIN ($API_DOMAIN) is not inside CLOUDFLARE_ZONE ($CLOUDFLARE_ZONE)"
  [ "$WEB_DOMAIN" != "$API_DOMAIN" ] || die "WEB_DOMAIN and API_DOMAIN must differ"
  [ "$WORKER_SERVICE" != "$BACKEND_SERVICE" ] && [ "$WORKER_SERVICE" != "$WEB_SERVICE" ] \
    && [ "$WORKER_SERVICE" != "$POSTGRES_SERVICE" ] || die "WORKER_SERVICE must differ from the API, web, and database service names"
  case $WEB_HOSTING in
    workers | railway) ;;
    *) die "WEB_HOSTING must be workers or railway, not $WEB_HOSTING" ;;
  esac
  printf '%s' "$WORKERS_SCRIPT" | grep -Eq '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$' \
    || die "WORKERS_SCRIPT must be a lowercase Worker name: $WORKERS_SCRIPT"
  if daemon_ingest_enabled; then
    validate_hostname "$DAEMON_INGEST_DOMAIN" DAEMON_INGEST_DOMAIN
    in_zone "$DAEMON_INGEST_DOMAIN" || die "DAEMON_INGEST_DOMAIN must be inside CLOUDFLARE_ZONE"
    [ "$DAEMON_INGEST_DOMAIN" != "$API_DOMAIN" ] && [ "$DAEMON_INGEST_DOMAIN" != "$WEB_DOMAIN" ] \
      || die "DAEMON_INGEST_DOMAIN must differ from the API and web domains"
    case $DAEMON_INGEST_SERVICE in
      "$BACKEND_SERVICE"|"$WORKER_SERVICE"|"$WEB_SERVICE"|"$POSTGRES_SERVICE")
        die "DAEMON_INGEST_SERVICE must differ from the other Relay services" ;;
    esac
    printf '%s' "$DAEMON_INGEST_WORKER" | grep -Eq '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$' \
      || die "DAEMON_INGEST_WORKER must be a lowercase Worker name"
    [ "$DAEMON_INGEST_WORKER" != "$WORKERS_SCRIPT" ] || die "DAEMON_INGEST_WORKER must differ from WORKERS_SCRIPT"
  fi
  case $COOKIE_DOMAIN in
    ".$CLOUDFLARE_ZONE") ;;
    *) die "COOKIE_DOMAIN must be .$CLOUDFLARE_ZONE so the web and API hosts share the session cookie" ;;
  esac
  case $GITHUB_REPO in
    */*) ;;
    *) die "GITHUB_REPO must look like owner/name" ;;
  esac
  if r2_enabled; then
    local key
    for key in RELAY_R2_ACCOUNT_ID RELAY_R2_ACCESS_KEY_ID RELAY_R2_SECRET_ACCESS_KEY RELAY_R2_BUCKET; do
      eval "[ -n \"\${$key:-}\" ]" || die "$key is required when RELAY_R2_BUCKET or any RELAY_R2_* key is set"
    done
  fi
  local provider id secret callback
  for provider in GMAIL GITHUB; do
    id=RELAY_CONNECTIONS_${provider}_CLIENT_ID
    secret=RELAY_CONNECTIONS_${provider}_CLIENT_SECRET
    callback=RELAY_CONNECTIONS_${provider}_CALLBACK_URL
    if [ -n "${!id:-}${!secret:-}${!callback:-}" ]; then
      [ -n "${!id:-}" ] && [ -n "${!secret:-}" ] && [ -n "${!callback:-}" ] \
        || die "$id, $secret and $callback must all be set together"
    fi
  done
  [ "${1:-}" != update ] || return 0
  validate_mail
}

validate_mail() {
  if mail_enabled; then
    local key
    for key in $MAIL_KEYS; do
      eval "[ -n \"\${$key:-}\" ]" || die "$key is required when any RELAY_MAIL_* key is set"
    done
    mail_sender_address >/dev/null \
      || die "RELAY_MAIL_FROM must be an address such as invites@mail.$CLOUDFLARE_ZONE (a display name needs quotes: RELAY_MAIL_FROM=\"Relay <invites@mail.$CLOUDFLARE_ZONE>\")"
  fi
}

validate_hostname() {
  printf '%s' "$1" | grep -Eq '^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$' \
    || die "$2 is not a lowercase hostname: $1"
}

in_zone() {
  case $1 in
    "$CLOUDFLARE_ZONE" | *".$CLOUDFLARE_ZONE") return 0 ;;
    *) return 1 ;;
  esac
}

# R2 is on when any of its keys is configured; validate_config demands all four.
r2_enabled() {
  [ -n "${RELAY_R2_BUCKET:-}${RELAY_R2_ACCOUNT_ID:-}${RELAY_R2_ACCESS_KEY_ID:-}${RELAY_R2_SECRET_ACCESS_KEY:-}" ]
}

require_r2_storage() {
  r2_enabled || die "separate API and worker services require R2; set all four RELAY_R2_* keys in the deploy config (see deploy/README.md)"
}

MAIL_KEYS="RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID RELAY_MAIL_CLOUDFLARE_API_TOKEN RELAY_MAIL_FROM"

# Waitlist email is on when any of its keys is configured; the backend refuses
# to start half-configured, so validate_config demands all three first.
mail_enabled() {
  [ -n "${RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID:-}${RELAY_MAIL_CLOUDFLARE_API_TOKEN:-}${RELAY_MAIL_FROM:-}" ]
}

# Email is explicitly off: every key is present in the config and empty.
# Absent keys say nothing — they may have been set in Railway by hand — so only
# this form lets a deploy remove them.
mail_disabled_explicitly() {
  [ -n "${RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID+x}" ] && [ -n "${RELAY_MAIL_CLOUDFLARE_API_TOKEN+x}" ] \
    && [ -n "${RELAY_MAIL_FROM+x}" ] && ! mail_enabled
}

# The bare address in RELAY_MAIL_FROM ("Name <a@b>" or "a@b"); fails when
# there is none.
mail_sender_address() {
  local from=${RELAY_MAIL_FROM:-} address
  case $from in
    *"<"*">"*) address=${from##*<}; address=${address%%>*} ;;
    *) address=$from ;;
  esac
  printf '%s' "$address" | grep -Eq '^[^@[:space:]<>"]+@[^@[:space:]<>"]+\.[^@[:space:]<>"]+$' || return 1
  printf '%s\n' "$address"
}

random_secret() {
  openssl rand -hex 32
}

# Print an auth header for curl's `-H @file`, so tokens never appear in argv.
bearer_header() {
  printf 'Authorization: Bearer %s\n' "$1"
}
