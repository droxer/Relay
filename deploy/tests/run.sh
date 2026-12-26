#!/usr/bin/env bash
# Runs deploy.sh against tests/mock_api.py: a full provision, then a second
# run that must change nothing, then the failure modes that must stop a run.
#   deploy/tests/run.sh
set -euo pipefail

TESTS_DIR=$(cd "$(dirname "$0")" && pwd)
BACKEND_PREDEPLOY=$(jq -c .preDeployCommand "$TESTS_DIR/../services/backend.json")
bash "$TESTS_DIR/transport.sh"
python3 "$TESTS_DIR/dockerfile.py"
python3 "$TESTS_DIR/source.py"
python3 "$TESTS_DIR/workers.py"
node "$TESTS_DIR/worker.mjs"
node "$TESTS_DIR/daemon-ingest-worker.mjs"
bash "$TESTS_DIR/verify-worker-cache.sh"
bash "$TESTS_DIR/release.sh"
bash "$TESTS_DIR/incremental.sh"
python3 "$TESTS_DIR/release-config.py"
bash "$TESTS_DIR/workers-source.sh"
DEPLOY=$TESTS_DIR/../deploy.sh
WORK=$(mktemp -d)
REAL_GIT=$(command -v git)
export REAL_GIT
mkdir -p "$WORK/source" "$WORK/bin"
python3 - "$TESTS_DIR/../.." "$WORK/source" <<'PY_SOURCE'
from pathlib import Path
import shutil
import sys
source, target = map(Path, sys.argv[1:])
for name in ["backend/Dockerfile", "web/Dockerfile", "web/Caddyfile", "tools/build-computer.mjs", "package.json", "package-lock.json", "tsconfig.options.json", "backend/pyproject.toml", "backend/uv.lock", "packages/relay-core/package.json", "packages/relay-daemon/package.json", "web/package.json", "backend/relay/processes.py", "backend/relay/background.py", "backend/relay/cli.py", "backend/relay/__main__.py", "deploy/workers/worker.js", "deploy/workers/_headers", "deploy/workers/daemon-ingest.js"]:
    (target / name).parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source / name, target / name)
PY_SOURCE
git -C "$WORK/source" init -q
git -C "$WORK/source" add .
git -C "$WORK/source" -c user.name=Test -c user.email=test@example.invalid commit -qm 'valid fixture'
SOURCE_COMMIT=$(git -C "$WORK/source" rev-parse HEAD)
rm "$WORK/source/web/Dockerfile"
printf '\nRUN --mount=type=cache,target=/root/.cache/uv true\n' >> "$WORK/source/backend/Dockerfile"
git -C "$WORK/source" add -A
git -C "$WORK/source" -c user.name=Test -c user.email=test@example.invalid commit -qm 'invalid fixture'
BAD_SOURCE_COMMIT=$(git -C "$WORK/source" rev-parse HEAD)
TEST_SOURCE_REPO=$WORK/source
export TEST_SOURCE_REPO
cat > "$WORK/bin/git" <<'GIT_STUB'
#!/usr/bin/env bash
args=()
for arg in "$@"; do
  case $arg in https://github.com/*.git) args+=("$TEST_SOURCE_REPO") ;; *) args+=("$arg") ;; esac
done
exec "$REAL_GIT" "${args[@]}"
GIT_STUB
chmod +x "$WORK/bin/git"
# Stands in for the Docker build of the web export: records the build, and
# `docker cp` yields a small export with a page, a hashed asset and a font.
DOCKER_LOG=$WORK/docker.log
export DOCKER_LOG
cat > "$WORK/bin/docker" <<'DOCKER_STUB'
#!/usr/bin/env bash
set -euo pipefail
case $1 in
  build)
    printf '%s\n' "$*" >> "$DOCKER_LOG"
    tar -tf - | grep -qx 'web/Dockerfile' || { echo 'build context lacks web/Dockerfile' >&2; exit 1; }
    while [ $# -gt 0 ]; do
      [ "$1" = --iidfile ] && printf 'sha256:test-image' > "$2"
      shift
    done
    ;;
  create) echo ctr-test ;;
  cp)
    mkdir -p "$3/_next/static/chunks"
    printf '<html><script src="/_next/static/chunks/app-1.js"></script></html>' > "$3/index.html"
    printf 'console.log(1)' > "$3/_next/static/chunks/app-1.js"
    printf 'wOF2' > "$3/_next/static/chunks/font.woff2"
    ;;
  rm) ;;
  *) echo "unexpected docker $*" >&2; exit 1 ;;
esac
DOCKER_STUB
chmod +x "$WORK/bin/docker"
PORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
MOCK_PID=
FAILURES=0

stop_mock() {
  [ -n "$MOCK_PID" ] || return 0
  kill "$MOCK_PID" 2>/dev/null || true
  wait "$MOCK_PID" 2>/dev/null || true
  MOCK_PID=
}

cleanup() {
  stop_mock
  rm -rf "$WORK"
}
trap cleanup EXIT

start_mock() {
  stop_mock
  python3 "$TESTS_DIR/mock_api.py" "$PORT" &
  MOCK_PID=$!
  local i=0
  until curl -s "http://127.0.0.1:$PORT/__state" >/dev/null; do
    i=$((i + 1))
    [ "$i" -lt 50 ] || { echo "mock API did not start" >&2; exit 1; }
    sleep 0.1
  done
}

write_config() {
  cat >"$WORK/deploy.env" <<EOF
RAILWAY_API_URL=http://127.0.0.1:$PORT/graphql/v2
CLOUDFLARE_API_URL=http://127.0.0.1:$PORT/client/v4
RAILWAY_API_TOKEN=test-railway-token
CLOUDFLARE_API_TOKEN=test-cloudflare-token
RELAY_R2_ACCOUNT_ID=acct
RELAY_R2_ACCESS_KEY_ID=key
RELAY_R2_SECRET_ACCESS_KEY=secret
RELAY_R2_BUCKET=relay-artifacts
RAILWAY_DEPLOY_COMMIT=$SOURCE_COMMIT
DEPLOY_POLL_SECONDS=0
DEPLOY_TIMEOUT_SECONDS=5
DEPLOY_STATE_DIR=$WORK/receipts
$*
EOF
}

state() { curl -s "http://127.0.0.1:$PORT/__state"; }

deploy() { PATH="$WORK/bin:$PATH" DEPLOY_CONFIG=$WORK/deploy.env "$DEPLOY" "$@"; }

check() {
  local label=$1 filter=$2
  if jq -e "$filter" >/dev/null <<<"$STATE"; then
    echo "ok    $label"
  else
    echo "FAIL  $label"
    FAILURES=$((FAILURES + 1))
  fi
}

expect_failure() {
  local label=$1 pattern=$2 output status
  shift 2
  output=$("$@" 2>&1) && status=0 || status=$?
  LAST_FAILURE_OUTPUT=$output
  if [ "$status" -eq 0 ]; then
    echo "FAIL  $label: the run succeeded"
    FAILURES=$((FAILURES + 1))
  elif grep -q -- "$pattern" <<<"$output"; then
    echo "ok    $label"
  else
    echo "FAIL  $label: expected '$pattern' in: $output"
    FAILURES=$((FAILURES + 1))
  fi
}

# Probes of the live hostnames answer $TEST_PROBE_CODE; every other request
# reaches the mock API. Railway calls a hung process SUCCESS, so only the
# probe can tell it is down.
REAL_CURL=$(command -v curl)
export REAL_CURL
cat > "$WORK/bin/curl" <<'CURL_STUB'
#!/usr/bin/env bash
case "$*" in
  *" -D - "*) printf 'Access-Control-Allow-Origin: https://get-relay.cc\nAccess-Control-Allow-Credentials: true\n' ; exit 0 ;;
  *" -w "*up.railway.app*) echo 403; exit 0 ;;
esac
edge=false
for arg in "$@"; do
  case $arg in @/dev/fd/*) edge=true ;; esac
done
for arg in "$@"; do
  case $arg in
    https://get-relay.cc/version.json) printf '{"buildId":"%s"}' "$RAILWAY_DEPLOY_COMMIT"; exit 0 ;;
    https://ingest.get-relay.cc/healthz) printf '%s' "${TEST_INGEST_HEALTH_CODE:-200}"; exit 0 ;;
    https://ingest.get-relay.cc/api/v1/daemon-nodes/release-probe/events)
      if $edge; then printf 400; else printf 403; fi
      exit 0 ;;
    https://ingest.get-relay.cc/api/v1/auth/me)
      if $edge; then printf 404; else printf 403; fi
      exit 0 ;;
  esac
  case $arg in https://*get-relay.cc*) printf '%s' "${TEST_PROBE_CODE:-200}"; exit 0 ;; esac
done
exec "$REAL_CURL" "$@"
CURL_STUB
chmod +x "$WORK/bin/curl"

echo "--- first run provisions everything (web UI on Workers)"
start_mock
write_config 'RELAY_CHANNELS_ENABLED=1
RELAY_CHAT_SECRET_KEY=mock-key'
expect_failure "agent-ids does not provision a missing project" 'not found' deploy agent-ids
STATE=$(state)
check "agent-ids leaves an unprovisioned account untouched" '.projects | length == 0'
expect_failure "config requires an existing project" 'not found' deploy config
expect_failure "update requires an existing project" 'not found' deploy update
STATE=$(state)
check "update leaves an unprovisioned account untouched" '.projects | length == 0'
deploy up 2>"$WORK/first.log" || { cat "$WORK/first.log"; exit 1; }
grep -q "All checks passed" "$WORK/first.log"
FIRST=$(state)
STATE=$FIRST

svc() { printf '(.projects[] | .services[] | select(.name == "%s"))' "$1"; }
BACKEND=$(svc relay-backend)
WORKER=$(svc relay-worker)
WEB=$(svc relay-web)

check "one project named relay" '.projects | length == 1 and ([.[] | .name] == ["relay"])'
check "no Railway web service" '[.projects[] | .services[] | .name] | sort == ["Postgres", "relay-backend", "relay-worker"]'

check "backend Dockerfile, migrations, queue schema, healthcheck and one replica in the region" "$BACKEND | .config | .builder == \"RAILPACK\" and .dockerfilePath == \"backend/Dockerfile\" and .startCommand == \"relay serve\" and .preDeployCommand == $BACKEND_PREDEPLOY and .healthcheckPath == \"/healthz\" and .multiRegionConfig == {\"asia-southeast1-eqsg3a\": {\"numReplicas\": 1}} and (has(\"numReplicas\") | not) and .sleepApplication == false"
check "backend uses manual releases from droxer/Relay" "$BACKEND | .repo == \"droxer/Relay\" and .triggers == []"
check "backend deployment pins the requested commit" "$BACKEND | .deployments[0].commitSha == \"$SOURCE_COMMIT\""
check "backend deployed once" "$BACKEND | .deployments | length == 1"
check "separate worker uses the backend image without HTTP or schema setup" "$WORKER | .config | .dockerfilePath == \"backend/Dockerfile\" and .startCommand == \"relay worker\" and .preDeployCommand == [] and .healthcheckPath == null and .sleepApplication == false and .multiRegionConfig == {\"asia-southeast1-eqsg3a\": {\"numReplicas\": 1}}"
check "worker uses the same release" "$WORKER | .repo == \"droxer/Relay\" and .deployments[0].commitSha == \"$SOURCE_COMMIT\""
check "worker references API database and R2 secrets" "$WORKER | .variables | .DATABASE_URL == \"\${{relay-backend.DATABASE_URL}}\" and .RELAY_R2_SECRET_ACCESS_KEY == \"\${{relay-backend.RELAY_R2_SECRET_ACCESS_KEY}}\" and .RELAY_BLOB_STORE == \"\${{relay-backend.RELAY_BLOB_STORE}}\" and .RELAY_BACKGROUND_MODE == \"external\""
check "worker has no public domain" "$WORKER | .domains == []"

check "a new Postgres is redeployed into the region" "$(svc Postgres) | .deployments | length == 2 and .[0].regions == {\"asia-southeast1-eqsg3a\": {\"numReplicas\": 1}}"
check "backend reaches Postgres by reference" "$BACKEND | .variables.DATABASE_URL == \"\${{Postgres.DATABASE_URL}}\""
check "backend uses the external worker and sets no retired storage switch" "$BACKEND | .variables.RELAY_BACKGROUND_MODE == \"external\" and (.variables | has(\"RELAY_STORAGE\") | not)"
check "Railway allows graceful API shutdown" "$BACKEND | .variables.RAILWAY_DEPLOYMENT_DRAINING_SECONDS == \"35\""
check "backend public URLs, CORS, and cookie domain" "$BACKEND | .variables | .RELAY_PUBLIC_BACKEND_URL == \"https://api.get-relay.cc\" and .RELAY_PUBLIC_WEB_URL == \"https://get-relay.cc\" and .RELAY_CORS_ALLOW_ORIGINS == \"https://get-relay.cc\" and .RELAY_SESSION_COOKIE_DOMAIN == \".get-relay.cc\""
check "backend edge lock and client IP header" "$BACKEND | .variables | (.RELAY_EDGE_SECRET | length == 64) and .RELAY_CLIENT_IP_HEADER == \"CF-Connecting-IP\" and .RELAY_FORCE_SECURE_COOKIES == \"1\""
check "backend admin token generated" "$BACKEND | .variables.RELAY_ADMIN_TOKEN | length == 64"
check "channels enabled with initial key" "$BACKEND | .variables | .RELAY_CHANNELS_ENABLED == \"1\" and .RELAY_CHAT_SECRET_KEY == \"mock-key\""
check "waitlist on by default" "$BACKEND | .variables.RELAY_WAITLIST_ENABLED == \"1\""
check "cloud computers run on Fly Machines" "$BACKEND | .variables.RELAY_MANAGED_NODE_PROVIDER == \"fly-machines\""
check "R2 holds shared skill objects" "$BACKEND | .variables.RELAY_BLOB_STORE == \"r2\""
check "R2 needs no new volume" ".volumes | length == 0"
check "api domain on the backend" "$BACKEND | [.domains[].domain] == [\"api.get-relay.cc\"]"
check "apex is a proxied Worker-only record" '[.dns[] | select(.name == "get-relay.cc")] | length == 1 and .[0].type == "AAAA" and .[0].content == "100::" and .[0].proxied'
check "api CNAME proxied" '[.dns[] | select(.name == "api.get-relay.cc" and .type == "CNAME" and .proxied)] | length == 1'
check "ACME challenge stays DNS-only" '[.dns[] | select(.name | startswith("_acme-challenge.")) | .proxied] == [false]'
check "ownership TXT record for the API" '[.dns[] | select(.type == "TXT") | .name] == ["_railway-verify.api.get-relay.cc"]'
check "TLS Full (strict) and Always Use HTTPS" '.settings.ssl == "strict" and .settings.always_use_https == "on"'
check "HTTP/3, 0-RTT, Early Hints and Smart Tiered Cache" '.settings | .http3 == "on" and .["0rtt"] == "on" and .early_hints == "on" and .tiered_cache_smart_topology_enable == "on"'
check "edge rule sends the backend's secret to the API host only" "
  ($BACKEND | .variables.RELAY_EDGE_SECRET) as \$secret |
  [.rulesets.http_request_late_transform[] | select(.ref == \"relay_edge_secret\")] |
  length == 1 and .[0].action_parameters.headers[\"X-Relay-Edge\"].value == \$secret
  and .[0].expression == \"(http.host eq \\\"api.get-relay.cc\\\")\""
check "someone else's transform rule is kept" '[.rulesets.http_request_late_transform[] | select(.id == "foreign-1")] | length == 1'
check "five Relay cache rules" '[.rulesets.http_request_cache_settings[] | select(.ref | startswith("relay_cache_"))] | length == 5'
check "hashed web assets never keep an error at the edge" '.rulesets.http_request_cache_settings[] | select(.ref == "relay_cache_next_static") | .action_parameters.edge_ttl.status_code_ttl == [{"status_code_range": {"from": 400, "to": 599}, "value": -1}]'
check "Worker relay-web serves the export through the assets binding" '.workers["relay-web"] | .metadata.main_module == "worker.js" and .metadata.bindings == [{"type": "assets", "name": "ASSETS"}, {"type": "plain_text", "name": "RELAY_API_ORIGIN", "text": "https://api.get-relay.cc"}] and (.module | contains("env.ASSETS.fetch"))'
check "Worker falls through to worker.js on a miss and carries _headers" '.workers["relay-web"].metadata.assets.config | .not_found_handling == "none" and (._headers | contains("immutable"))'
check "Worker manifest holds the export" '.workers["relay-web"].manifest | keys == ["/_next/static/chunks/app-1.js", "/_next/static/chunks/font.woff2", "/index.html"]'
check "assets upload with their content types" '[.assets[] | .type] | sort == ["font/woff2", "text/html", "text/javascript"]'
check "web host routes to the Worker" '.routes == [.routes[0]] and .routes[0].pattern == "get-relay.cc/*" and .routes[0].script == "relay-web"'
if grep -q -- '--build-arg NEXT_PUBLIC_RELAY_API_ORIGIN=https://api.get-relay.cc' "$DOCKER_LOG" \
  && grep -q -- '--build-arg NEXT_PUBLIC_RELAY_SITE_URL=https://get-relay.cc' "$DOCKER_LOG" \
  && grep -q -- '--build-arg NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=1' "$DOCKER_LOG" \
  && grep -q -- '-f RelayWeb.cached --target build' "$DOCKER_LOG"; then
  echo "ok    web export builds in Docker from the release source, pointed at the API"
else
  echo "FAIL  web export build arguments: $(cat "$DOCKER_LOG")"
  FAILURES=$((FAILURES + 1))
fi

echo "--- second run changes nothing"
write_config 'RELAY_CHANNELS_ENABLED=1
RELAY_CHAT_SECRET_KEY=ignored-replacement'
deploy up 2>"$WORK/second.log" || { cat "$WORK/second.log"; exit 1; }
STATE=$(state)
check "channels keep existing encryption key" "$BACKEND | .variables.RELAY_CHAT_SECRET_KEY == \"mock-key\""
STATE=$(jq -n --argjson a "$FIRST" --argjson b "$(state)" '{a: $a, b: $b}')
for op in ProjectCreate ServiceCreate TemplateDeploy ServiceRedeploy VolumeCreate DomainCreate Connect cf.dns.create cf.dns.update \
  cf.settings.ssl cf.settings.always_use_https cf.settings.http3 cf.settings.0rtt cf.settings.early_hints \
  cf.settings.tiered_cache_smart_topology_enable cf.rules.http_request_late_transform cf.rules.http_request_cache_settings \
  cf.routes.create cf.routes.update cf.workers.upload; do
  check "no new $op" ".a.calls[\"$op\"] == .b.calls[\"$op\"]"
done
check "secrets are not rotated" "(.a | $BACKEND | .variables) == (.b | $BACKEND | .variables)"
check "DNS records are not duplicated" '(.a.dns | length) == (.b.dns | length)'
check "backend deployed again" ".b | $BACKEND | .deployments | length == 2"
check "Worker republished" '.b.calls["cf.workers.script"] == 2'

echo "--- config applies variables at the running commits without provisioning"
write_config 'CLOUDFLARE_API_TOKEN=
RESTART_HEALTH_SECONDS=0
RAILWAY_DEPLOY_COMMIT=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
RELAY_CONNECTIONS_GMAIL_CLIENT_ID=client
RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET=mail-secret
RELAY_CONNECTIONS_GMAIL_CALLBACK_URL=https://api.get-relay.cc/api/v1/connections/callback/gmail
RELAY_CONNECTIONS_ENCRYPTION_KEY=test-key'
BEFORE=$(state)
deploy config 2>"$WORK/config.log" || { cat "$WORK/config.log"; exit 1; }
STATE=$(state)
check "config sets Gmail on the API" "$BACKEND | .variables.RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET == \"mail-secret\""
check "worker references Gmail credentials" "$WORKER | .variables.RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET == \"\${{relay-backend.RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET}}\""
check "new API deployment loads Gmail" "$BACKEND | .deployments[0].appliedVariables.RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET == \"mail-secret\""
check "config keeps serving commits" "[$BACKEND, $WORKER] | all(.deployments[0].commitSha == \"$SOURCE_COMMIT\")"
export TEST_PROBE_CODE=502
expect_failure "config stops at an unhealthy API" "relay-backend did not become healthy" deploy config
unset TEST_PROBE_CODE
deploy config 2>>"$WORK/config.log"
STATE=$(jq -nc --argjson a "$BEFORE" --argjson b "$(state)" '{a:$a,b:$b}')
check "config leaves infrastructure intact" 'def fixed: del(.calls, .observed_successful_deployments, .projects[].services[].variables, .projects[].services[].deployments); (.a|fixed) == (.b|fixed)'
check "repeat config skips unchanged values" '.b.calls.VariablesUpsert == (.a.calls.VariablesUpsert + 2)'
check "config refreshes API and worker on retry" '.b.calls.Deploy == (.a.calls.Deploy + 5)'
check "config preserves service settings and Cloudflare" '.a.calls as $a | .b.calls as $b | ["ServiceConfig","VariableDelete","cf.workers.script"] | all(. as $k | $a[$k] == $b[$k])'

echo "--- manual release disables every legacy branch trigger before building"
for name in relay-backend relay-worker; do
  SERVICE_ID=$(state | jq -r --arg name "$name" '.projects[].services | to_entries[] | select(.value.name == $name) | .key')
  curl -fsS -X POST -H 'Content-Type: application/json' -H 'Authorization: Bearer test-railway-token' \
    "http://127.0.0.1:$PORT/graphql/v2" --data-binary "$(jq -nc --arg id "$SERVICE_ID" \
    '{query: "mutation Connect { serviceConnect }", variables: {id: $id, input: {repo: "droxer/Relay", branch: "main"}}}')" >/dev/null
done
write_config "RELAY_ADMIN_TOKEN=should-not-be-applied"
deploy update 2>"$WORK/manual-release.log" || { cat "$WORK/manual-release.log"; exit 1; }
grep -q "All checks passed" "$WORK/manual-release.log"
if grep -Eq 'Railway: project|Cloudflare: zone' "$WORK/manual-release.log"; then
  echo "FAIL  update ran provisioning"
  exit 1
fi
STATE=$(state)
check "update preserves deployed backend settings" "$BACKEND | .variables.RELAY_ADMIN_TOKEN != \"should-not-be-applied\""
write_config
check "update removes legacy triggers and deploys the selected commit" "[$BACKEND, $WORKER] | all(.triggers == [] and .deployments[0].commitSha == \"$SOURCE_COMMIT\")"

echo "--- unchanged update skips both builds and still verifies"
BEFORE=$(state | jq '.calls.Deploy')
WEB_BUILDS=$(wc -l < "$DOCKER_LOG")
deploy update 2>"$WORK/noop.log" || { cat "$WORK/noop.log"; exit 1; }
grep -q "Release plan (auto) web=false backend=false" "$WORK/noop.log"
grep -q "All checks passed" "$WORK/noop.log"
grep -q "Total took" "$WORK/noop.log"
[ "$BEFORE" = "$(state | jq '.calls.Deploy')" ]
[ "$WEB_BUILDS" = "$(wc -l < "$DOCKER_LOG")" ]
deploy update --web 2>"$WORK/web-only.log" || { cat "$WORK/web-only.log"; exit 1; }
[ "$BEFORE" = "$(state | jq '.calls.Deploy')" ]
[ "$((WEB_BUILDS + 1))" = "$(wc -l < "$DOCKER_LOG" | tr -d ' ')" ]
deploy update --backend 2>"$WORK/backend-only.log" || { cat "$WORK/backend-only.log"; exit 1; }
[ "$((BEFORE + 2))" = "$(state | jq '.calls.Deploy')" ]
[ "$((WEB_BUILDS + 1))" = "$(wc -l < "$DOCKER_LOG" | tr -d ' ')" ]
expect_failure "invalid scope stops the release" "unknown update scope" deploy update --oops

echo "--- a failed backend release does not publish the web UI"
curl -fsS -X POST -H 'Content-Type: application/json' "http://127.0.0.1:$PORT/__scenario" -d '{"relay-backend":"FAILED"}' >/dev/null
BEFORE=$(state | jq '.calls["cf.workers.script"]')
BEFORE_WORKER_DEPLOYMENTS=$(state | jq -c "$WORKER | .deployments")
expect_failure "backend failure stops the release" "the web UI was not published" deploy update --full
STATE=$(jq -nc --argjson before "$BEFORE" --argjson after "$(state | jq '.calls["cf.workers.script"]')" '{before: $before, after: $after}')
check "no Worker upload after a failed backend" '.before == .after'
STATE=$(state)
check "API failure leaves the previous worker deployment running" "$WORKER | .deployments == $BEFORE_WORKER_DEPLOYMENTS"
curl -fsS -X POST -H 'Content-Type: application/json' "http://127.0.0.1:$PORT/__scenario" -d '{"relay-worker":"CRASHED"}' >/dev/null
expect_failure "worker failure stops the release" "worker deployment failed" deploy update
if grep -q "Railway returned no build or deployment logs" <<<"$LAST_FAILURE_OUTPUT" \
  && grep -q "railway.com/project/.*&id=" <<<"$LAST_FAILURE_OUTPUT"; then
  echo "ok    a failure without Railway logs says where to look"
else
  echo "FAIL  a failure without Railway logs says where to look: $LAST_FAILURE_OUTPUT"
  FAILURES=$((FAILURES + 1))
fi
STATE=$(jq -nc --argjson before "$BEFORE" --argjson after "$(state | jq '.calls["cf.workers.script"]')" '{before: $before, after: $after}')
check "no UI publish after a failed worker" '.before == .after'


echo "--- up upgrades an existing backend"
start_mock
write_config
deploy railway 2>/dev/null
curl -fsS -X POST -H 'Content-Type: application/json' "http://127.0.0.1:$PORT/__remove_service" -d '{"name":"relay-worker"}' >/dev/null
BEFORE=$(state | jq '.calls.VariablesUpsert')
expect_failure "config refuses to provision a missing worker" 'relay-worker not found' deploy config
STATE=$(state)
check "missing worker blocks config before writes" ".calls.VariablesUpsert == $BEFORE"
expect_failure "update refuses to provision a missing worker" 'relay-worker not found' deploy update
LEGACY_BACKEND_ID=$(state | jq -r '.projects[].services | to_entries[] | select(.value.name == "relay-backend") | .key')
# Simulate an existing branch-connected service with autodeploy enabled.
curl -fsS -X POST -H 'Content-Type: application/json' -H 'Authorization: Bearer test-railway-token' \
  "http://127.0.0.1:$PORT/graphql/v2" --data-binary "$(jq -nc --arg id "$LEGACY_BACKEND_ID" \
  '{query: "mutation Connect { serviceConnect }", variables: {id: $id, input: {repo: "droxer/Relay", branch: "main"}}}')" >/dev/null
LEGACY_CONFIG=$(state | jq -c "$BACKEND | .config | .startCommand = \"relay\" | .preDeployCommand = [\"alembic -c backend/alembic.ini upgrade head\"]")
curl -fsS -X POST -H 'Content-Type: application/json' -H 'Authorization: Bearer test-railway-token' \
  "http://127.0.0.1:$PORT/graphql/v2" --data-binary "$(jq -nc --arg id "$LEGACY_BACKEND_ID" --argjson config "$LEGACY_CONFIG" \
  '{query: "mutation ServiceConfig { serviceInstanceUpdate }", variables: {serviceId: $id, input: $config}}')" >/dev/null
curl -fsS -X POST -H 'Content-Type: application/json' -H 'Authorization: Bearer test-railway-token' \
  "http://127.0.0.1:$PORT/graphql/v2" --data-binary "$(jq -nc --arg id "$LEGACY_BACKEND_ID" \
  '{query: "mutation VariablesUpsert { variableCollectionUpsert }", variables: {input: {serviceId: $id, variables: {RELAY_BACKGROUND_MODE: "embedded", CUSTOM_RUNTIME_SETTING: "keep-me", RELAY_TASK_SCHEDULER_INTERVAL_SECONDS: "30", PORT: "9000", RAILWAY_RUN_UID: "0", RAILWAY_DEPLOYMENT_DRAINING_SECONDS: "90"}, skipDeploys: true}}}')" >/dev/null
deploy up 2>"$WORK/legacy-release.log" || { cat "$WORK/legacy-release.log"; exit 1; }
STATE=$(state)
check "up installs API-only startup and queue setup" "$BACKEND | .config.startCommand == \"relay serve\" and .config.preDeployCommand == $BACKEND_PREDEPLOY"
check "up enables external mode without replacing custom variables" "$BACKEND | .variables.RELAY_BACKGROUND_MODE == \"external\" and .variables.CUSTOM_RUNTIME_SETTING == \"keep-me\""
check "up preserves a longer configured drain period" "$BACKEND | .variables.RAILWAY_DEPLOYMENT_DRAINING_SECONDS == \"90\""
check "up disables legacy autodeploy and pins the selected commit" "$BACKEND | .triggers == [] and .deployments[0].commitSha == \"$SOURCE_COMMIT\""
check "up creates a missing worker" "$WORKER | .config.startCommand == \"relay worker\" and .deployments[0].commitSha == \"$SOURCE_COMMIT\""
check "custom scheduler configuration follows the API" "$WORKER | .variables.RELAY_TASK_SCHEDULER_INTERVAL_SECONDS == \"\${{relay-backend.RELAY_TASK_SCHEDULER_INTERVAL_SECONDS}}\""
check "worker does not inherit API listener or platform settings" "$WORKER | .variables | (has(\"PORT\") or has(\"RAILWAY_RUN_UID\")) | not"


echo "--- moving region"
start_mock
write_config 'WEB_HOSTING=railway'
deploy up 2>/dev/null || exit 1
write_config 'WEB_HOSTING=railway
RAILWAY_REGION=europe-west4-drams3a'
deploy railway 2>"$WORK/region-railway.log"
STATE=$(state)
if grep -q "Postgres runs in asia-southeast1-eqsg3a, not europe-west4-drams3a" "$WORK/region-railway.log"; then
  echo "ok    a re-run names the Postgres region it will not move"
else
  echo "FAIL  no warning that Postgres stays in its old region: $(cat "$WORK/region-railway.log")"
  FAILURES=$((FAILURES + 1))
fi
check "a re-run never moves Postgres" "$(svc Postgres) | .regions == {\"asia-southeast1-eqsg3a\": {\"numReplicas\": 1}}"
check "a changed region replaces the old one instead of adding a copy" "$BACKEND | .config.multiRegionConfig == {\"asia-southeast1-eqsg3a\": null, \"europe-west4-drams3a\": {\"numReplicas\": 1}}"
expect_failure "a region move needs confirmation" "CONFIRM_REGION_MOVE=europe-west4-drams3a" deploy region
write_config 'WEB_HOSTING=railway
RAILWAY_REGION=europe-west4-drams3a
CONFIRM_REGION_MOVE=europe-west4-drams3a'
deploy region 2>"$WORK/region.log" || { cat "$WORK/region.log"; exit 1; }
STATE=$(state)
check "every service is redeployed into the new region" "[$(svc Postgres), $BACKEND, $WORKER, $WEB] | all(.deployments[0].regions == {\"europe-west4-drams3a\": {\"numReplicas\": 1}})"
check "a moved service keeps its commit" "$BACKEND | .deployments[0].commitSha == \"$SOURCE_COMMIT\""
BEFORE=$(state | jq '.calls.ServiceRedeploy')
deploy region 2>/dev/null || exit 1
STATE=$(jq -nc --argjson before "$BEFORE" --argjson after "$(state | jq '.calls.ServiceRedeploy')" '{before: $before, after: $after}')
check "a second region run redeploys nothing" '.before == .after'

echo "--- moving an existing Railway-hosted UI to Workers"
start_mock
write_config 'WEB_HOSTING=railway'
deploy railway 2>/dev/null && deploy cloudflare 2>/dev/null
LEGACY_WEB_ID=$(state | jq -r '.projects[].services | to_entries[] | select(.value.name == "relay-web") | .key')
curl -fsS -X POST -H 'Content-Type: application/json' -H 'Authorization: Bearer test-railway-token' \
  "http://127.0.0.1:$PORT/graphql/v2" --data-binary "$(jq -nc --arg id "$LEGACY_WEB_ID" \
  '{query: "mutation Connect { serviceConnect }", variables: {id: $id, input: {repo: "droxer/Relay", branch: "main"}}}')" >/dev/null
write_config
deploy up 2>"$WORK/move.log" || { cat "$WORK/move.log"; exit 1; }
STATE=$(state)
check "the Railway CNAME stays as the rollback path" '[.dns[] | select(.name == "get-relay.cc") | .type] == ["CNAME"]'
check "the route answers in front of it" '.routes[0].pattern == "get-relay.cc/*" and .routes[0].script == "relay-web"'
if grep -q "relay-web is unused now" "$WORK/move.log"; then
  echo "ok    the old web service is flagged for deletion, not deleted"
else
  echo "FAIL  no note about the unused relay-web service"
  FAILURES=$((FAILURES + 1))
fi
check "the old web service is left in place" "[$WEB] | length == 1"
check "the retained Railway UI cannot autodeploy on merged PRs" "$WEB | .triggers == [] and (.deployments | length == 1)"

echo "--- a route held by another Worker is never taken over"
start_mock
write_config
deploy railway 2>/dev/null && deploy cloudflare 2>/dev/null
curl -s -X POST -H 'Content-Type: application/json' \
  "http://127.0.0.1:$PORT/__seed_route" -d '{"pattern": "get-relay.cc/*", "script": "marketing-site"}' >/dev/null
expect_failure "a foreign Worker route is refused" "already serves Worker marketing-site" deploy update

STATE=$(state)
check "route conflict blocks Railway deployments and Worker uploads" '(.calls.Deploy // 0) == 0 and (.calls["cf.workers.script"] // 0) == 0'

echo "--- web UI on Railway (WEB_HOSTING=railway)"
start_mock
write_config 'WEB_HOSTING=railway'
deploy up 2>"$WORK/railway.log" || { cat "$WORK/railway.log"; exit 1; }
deploy update 2>>"$WORK/railway.log" || { cat "$WORK/railway.log"; exit 1; }
STATE=$(state)
check "four services" '[.projects[] | .services[] | .name] | sort == ["Postgres", "relay-backend", "relay-web", "relay-worker"]'
check "web Dockerfile and healthcheck" "$WEB | .config | .builder == \"RAILPACK\" and .dockerfilePath == \"web/Dockerfile\" and .healthcheckPath == \"/healthz\" and .preDeployCommand == []"
check "all services use manual releases from droxer/Relay" "[$BACKEND, $WORKER, $WEB] | all(.repo == \"droxer/Relay\" and .triggers == [])"
check "all deployments pin the requested commit" "[$BACKEND, $WORKER, $WEB] | all(.deployments[0].commitSha == \"$SOURCE_COMMIT\")"
check "web build points at the API" "$WEB | .variables.NEXT_PUBLIC_RELAY_API_ORIGIN == \"https://api.get-relay.cc\""
check "Railway web build pins the release commit" "$WEB | .variables.RELAY_BUILD_ID == \"$SOURCE_COMMIT\""
check "web build declares its public address" "$WEB | .variables.NEXT_PUBLIC_RELAY_SITE_URL == \"https://get-relay.cc\""
check "apex domain on the web service" "$WEB | [.domains[].domain] == [\"get-relay.cc\"]"
check "apex CNAME proxied" '[.dns[] | select(.name == "get-relay.cc" and .type == "CNAME" and .proxied)] | length == 1'
check "ACME challenges stay DNS-only" '[.dns[] | select(.name | startswith("_acme-challenge.")) | .proxied] == [false, false]'
check "no Worker or route" '(.workers | length == 0) and (.routes | length == 0)'

echo "--- R2 config replaces the volume"
start_mock
write_config 'RELAY_R2_ACCOUNT_ID=acct
RELAY_R2_ACCESS_KEY_ID=key
RELAY_R2_SECRET_ACCESS_KEY=secret
RELAY_R2_BUCKET=relay-artifacts'
deploy railway 2>/dev/null
STATE=$(state)
check "R2 variables set" "$BACKEND | .variables.RELAY_BLOB_STORE == \"r2\" and .variables.RELAY_R2_BUCKET == \"relay-artifacts\""
check "no volume with R2" '.volumes | length == 0'

echo "--- waitlist and email variables pass through"
start_mock
write_config 'RELAY_WAITLIST_ENABLED=1
RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID=acct
RELAY_MAIL_CLOUDFLARE_API_TOKEN=send-only
RELAY_MAIL_FROM=invites@mail.get-relay.cc'
deploy railway 2>/dev/null
STATE=$(state)
check "waitlist and mail variables set" "$BACKEND | .variables.RELAY_WAITLIST_ENABLED == \"1\" and .variables.RELAY_MAIL_FROM == \"invites@mail.get-relay.cc\" and .variables.RELAY_MAIL_CLOUDFLARE_API_TOKEN == \"send-only\""
MAIL_OUT=$(deploy mail 2>&1)
if grep -q "email token is active on account acct" <<<"$MAIL_OUT" && grep -q "sender invites@mail.get-relay.cc is inside" <<<"$MAIL_OUT"; then
  echo "ok    mail preflight passes a live token and an in-zone sender"
else
  echo "FAIL  mail preflight: $MAIL_OUT"; FAILURES=$((FAILURES + 1))
fi

write_config 'RELAY_MAIL_CLOUDFLARE_API_TOKEN=stale-local-token'
deploy update 2>"$WORK/update-mail.log" || { cat "$WORK/update-mail.log"; exit 1; }
grep -q "email token is active on account acct" "$WORK/update-mail.log"

echo "--- dropping the mail keys leaves Railway alone; blanking them removes them"
write_config 'RELAY_WAITLIST_ENABLED=1'
DROP_OUT=$(deploy railway 2>&1)
STATE=$(state)
check "missing mail keys keep the values set in Railway" "$BACKEND | .variables.RELAY_MAIL_FROM == \"invites@mail.get-relay.cc\""
if grep -q "keeps RELAY_MAIL_\* set outside the config" <<<"$DROP_OUT"; then
  echo "ok    the run says the mail keys were kept"
else
  echo "FAIL  no note about kept mail keys: $DROP_OUT"; FAILURES=$((FAILURES + 1))
fi
write_config 'RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID=
RELAY_MAIL_CLOUDFLARE_API_TOKEN=
RELAY_MAIL_FROM='
deploy railway 2>/dev/null
STATE=$(state)
check "blank mail keys remove them from the API" "$BACKEND | .variables | has(\"RELAY_MAIL_FROM\") or has(\"RELAY_MAIL_CLOUDFLARE_API_TOKEN\") or has(\"RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID\") | not"
check "and their references from the worker" '[.projects[].services[] | select(.name == "relay-worker") | .variables | keys[] | select(startswith("RELAY_MAIL_"))] | length == 0'
deploy railway 2>/dev/null
STATE=$(state)
check "a second blank run deletes nothing more" "$BACKEND | .variables | has(\"RELAY_MAIL_FROM\") | not"

echo "--- the waitlist can be turned off"
start_mock
write_config 'RELAY_WAITLIST_ENABLED=0'
deploy railway 2>/dev/null
STATE=$(state)
check "waitlist off when opted out" "$BACKEND | .variables.RELAY_WAITLIST_ENABLED == \"0\""

echo "--- failures stop the run"
write_config 'RELAY_R2_ACCOUNT_ID=
RELAY_R2_ACCESS_KEY_ID=
RELAY_R2_SECRET_ACCESS_KEY=
RELAY_R2_BUCKET='
BEFORE=$(state | jq '.calls.ServiceConfig')
expect_failure "missing shared R2 storage stops provisioning" "separate API and worker services require R2" deploy railway
expect_failure "missing shared R2 storage stops up" "separate API and worker services require R2" deploy up
STATE=$(jq -nc --argjson before "$BEFORE" --argjson after "$(state | jq '.calls.ServiceConfig')" '{before: $before, after: $after}')
check "missing R2 changes no service configuration" '.before == .after'

write_config 'RELAY_R2_ACCOUNT_ID='
expect_failure "partial R2 config is refused" "RELAY_R2_ACCOUNT_ID is required" deploy railway
write_config 'RELAY_MAIL_FROM=invites@mail.get-relay.cc'
expect_failure "partial mail config is refused" "RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID is required" deploy railway
write_config 'RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID=acct
RELAY_MAIL_CLOUDFLARE_API_TOKEN=send-only
RELAY_MAIL_FROM=Relay <invites@mail.get-relay.cc>'
expect_failure "an unquoted display name stops the run" "syntax error" deploy railway
write_config 'RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID=acct
RELAY_MAIL_CLOUDFLARE_API_TOKEN=send-only
RELAY_MAIL_FROM=invites'
expect_failure "a sender without an address is refused" "RELAY_MAIL_FROM must be an address" deploy railway
write_config 'RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID=other-account
RELAY_MAIL_CLOUDFLARE_API_TOKEN=send-only
RELAY_MAIL_FROM="Relay <invites@mail.get-relay.cc>"'
expect_failure "a token that does not verify on its account fails the mail check" "is not an active Cloudflare token" deploy mail
write_config 'WEB_DOMAIN=relay.example.com'
expect_failure "domain outside the zone is refused" "is not inside CLOUDFLARE_ZONE" deploy railway
write_config 'RAILWAY_API_TOKEN=wrong'
expect_failure "a rejected Railway token stops the run" "Not Authorized" deploy railway
write_config 'WEB_HOSTING=pages'
expect_failure "unknown web hosting is refused" "WEB_HOSTING must be workers or railway" deploy railway
write_config 'WEB_HOSTING=railway'
deploy railway 2>/dev/null
curl -s -X POST -H 'Authorization: Bearer test-cloudflare-token' -H 'Content-Type: application/json' \
  "http://127.0.0.1:$PORT/client/v4/zones/zone-1/dns_records" \
  -d '{"type": "A", "name": "get-relay.cc", "content": "192.0.2.1"}' >/dev/null
expect_failure "an existing apex A record is never overwritten" "get-relay.cc already has A 192.0.2.1" deploy cloudflare
write_config
expect_failure "a DNS-only web record is refused for Workers" "get-relay.cc has DNS-only A 192.0.2.1" deploy cloudflare
start_mock
write_config 'WEB_HOSTING=railway'
deploy railway 2>/dev/null
curl -s -X POST -H 'Authorization: Bearer test-cloudflare-token' -H 'Content-Type: application/json' \
  "http://127.0.0.1:$PORT/client/v4/zones/zone-1/dns_records" \
  -d '{"type": "CNAME", "name": "get-relay.cc", "content": "other.example.com"}' >/dev/null
expect_failure "an existing unrelated CNAME is never overwritten" "already points to" deploy cloudflare
STATE=$(state)
check "foreign CNAME target is preserved" '.dns[0].content == "other.example.com"'
write_config 'RAILWAY_DEPLOY_COMMIT=not-a-sha'
expect_failure "invalid release SHA is refused" "must be a full lowercase commit SHA" deploy update
# Use already-connected services to exercise the repository guard.
write_config
deploy update 2>/dev/null
write_config 'GITHUB_REPO=someone/else'
BEFORE_CONFIG=$(state | jq '.calls.ServiceConfig')
expect_failure "connected repository mismatch is refused" "expected someone/else" deploy update
STATE=$(jq -nc --argjson before "$BEFORE_CONFIG" --argjson after "$(state | jq '.calls.ServiceConfig')" '{before: $before, after: $after}')
check "a repository mismatch never changes service configuration" '.before == .after'
expect_failure "standalone release is removed" "unknown command: release" deploy release
expect_failure "unknown command" "unknown command" deploy nonsense

echo "--- release validates source before creating deployments"
write_config "RAILWAY_DEPLOY_COMMIT=$BAD_SOURCE_COMMIT"
BEFORE=$(state | jq '.calls.Deploy')
BEFORE_CONFIG=$(state | jq '.calls.ServiceConfig')
expect_failure "unfixed selected commit is rejected" "missing required build input: web/Dockerfile" deploy update
STATE=$(jq -nc --argjson before "$BEFORE" --argjson after "$(state | jq '.calls.Deploy')" '{before: $before, after: $after}')
check "invalid source creates no deployments" '.before == .after'
STATE=$(jq -nc --argjson before "$BEFORE_CONFIG" --argjson after "$(state | jq '.calls.ServiceConfig')" '{before: $before, after: $after}')
check "invalid source never changes the running service configuration" '.before == .after'
write_config 'WEB_HOSTING=railway'
curl -fsS -X POST -H 'Content-Type: application/json' "http://127.0.0.1:$PORT/__scenario" \
  -d '{"relay-backend":"FAILED","relay-web":"CRASHED"}' >/dev/null
if deploy update --full > "$WORK/failure.out" 2>&1; then
  echo 'FAIL release succeeded with failed services'
  FAILURES=$((FAILURES + 1))
fi
for expected in 'relay-backend deployment' 'relay-web deployment' 'relay-backend build failure detail' 'relay-web build failure detail' '2 service deployment(s) failed'; do
  if grep -Fq "$expected" "$WORK/failure.out"; then
    echo "ok    failed release reports $expected"
  else
    cat "$WORK/failure.out"
    FAILURES=$((FAILURES + 1))
  fi
done

echo "--- agent-ids reads the startup migration status from the backend's logs"
# The newest backend deployment FAILED above; the line must come from the
# newest successful one.
seed_logs() {
  curl -fsS -X POST -H 'Content-Type: application/json' "http://127.0.0.1:$PORT/__logs" -d "$1" >/dev/null
}
seed_logs '{"relay-backend": ["Application startup complete."]}'
expect_failure "agent-ids without a status line says why" 'no agent-computer-ids line' deploy agent-ids
seed_logs '{"relay-backend": ["2026-10-17 | WARNING | agent-computer-ids pending agents=2 placements=1"]}'
expect_failure "agent-ids fails while records are pending" 'pending agents=2 placements=1' deploy agent-ids
seed_logs '{"relay-backend": ["x | WARNING | agent-computer-ids pending agents=2 placements=1", "x | INFO | agent-computer-ids converged"]}'
if output=$(deploy agent-ids 2>&1) && grep -q 'converged' <<<"$output"; then
  echo "ok    agent-ids reports the newest line once converged"
else
  echo "FAIL  agent-ids reports the newest line once converged: $output"
  FAILURES=$((FAILURES + 1))
fi
seed_logs '{"relay-backend": ["x | INFO | agent-computer-ids converged", "x | WARNING | agent-computer-ids pending agents=1 placements=0"]}'
expect_failure "a later pending status supersedes convergence" 'pending agents=1 placements=0' deploy agent-ids
start_mock
write_config
deploy railway 2>/dev/null
expect_failure "agent-ids requires a successful deployment" 'no successful deployment' deploy agent-ids

echo "--- status and restart judge a service by its hostname, not its deployment"
mock_post() { curl -fsS --max-time 5 -X POST -H 'Content-Type: application/json' "http://127.0.0.1:$PORT/$1" -d "$2" >/dev/null; }
start_mock
write_config RESTART_HEALTH_SECONDS=2
deploy up 2>/dev/null || { echo "FAIL  provisioning for status and restart"; exit 1; }
export TEST_PROBE_CODE=200
if output=$(deploy status 2>&1) && grep -q 'ok    relay-backend SUCCESS' <<<"$output" \
  && grep -q 'ok    relay-worker SUCCESS' <<<"$output" && grep -q 'ok    Postgres SUCCESS' <<<"$output" \
  && grep -q 'relay-backend answers https://api.get-relay.cc/api/v1/auth/status (200)' <<<"$output"; then
  echo "ok    status reports every running service"
else
  echo "FAIL  status reports every running service: $output"
  FAILURES=$((FAILURES + 1))
fi
TEST_PROBE_CODE=502
expect_failure "status fails a SUCCESS deployment whose hostname answers 502" 'relay-backend answers .* with 502' deploy status
TEST_PROBE_CODE=200
mock_post __crash '{"name": "relay-worker"}'
expect_failure "status fails a crashed service" 'FAIL  relay-worker CRASHED' deploy status

BEFORE=$(state)
deploy restart 2>"$WORK/restart.log" || { cat "$WORK/restart.log"; FAILURES=$((FAILURES + 1)); }
STATE=$(state)
check "restart restarts the API and the worker in place" '.calls["railway.restart.relay-backend"] == 1 and .calls["railway.restart.relay-worker"] == 1'
check "restart leaves Postgres alone unless named" '.calls["railway.restart.Postgres"] == null'
check "an accepted restart creates no deployment" "($(svc relay-backend) | .deployments | length) == ($(jq "$(svc relay-backend) | .deployments | length" <<<"$BEFORE"))"
check "restart brings a crashed worker back" "$(svc relay-worker) | .deployments[0].status == \"SUCCESS\""

mock_post __refuse_restart '["relay-backend"]'
deploy restart backend 2>"$WORK/refused.log" || { cat "$WORK/refused.log"; FAILURES=$((FAILURES + 1)); }
STATE=$(state)
check "a refused restart redeploys the same build" "(.calls[\"railway.redeploy.relay-backend\"] == 1) and ($(svc relay-backend) | .deployments[0].commitSha == .deployments[1].commitSha)"
check "naming a service restarts only that service" '.calls["railway.restart.relay-worker"] == 1'
if grep -q 'redeploying the same build' "$WORK/refused.log"; then
  echo "ok    a refused restart says it is redeploying"
else
  echo "FAIL  a refused restart says it is redeploying: $(cat "$WORK/refused.log")"
  FAILURES=$((FAILURES + 1))
fi

mock_post __refuse_restart '[]'
TEST_PROBE_CODE=502
expect_failure "a service that never answers fails the restart" 'restart did not recover: relay-backend' deploy restart backend
STATE=$(state)
check "an unanswered restart falls back to a redeploy" '.calls["railway.redeploy.relay-backend"] == 2'
TEST_PROBE_CODE=200
deploy restart postgres 2>/dev/null || { echo "FAIL  restart postgres"; FAILURES=$((FAILURES + 1)); }
STATE=$(state)
check "postgres restarts only when named" '.calls["railway.restart.Postgres"] == 1'
expect_failure "restart rejects an unknown service" 'unknown service: cache' deploy restart cache

echo "--- optional daemon ingestion routes write traffic to a separate service"
start_mock
write_config 'DAEMON_INGEST_DOMAIN=ingest.get-relay.cc
RESTART_HEALTH_SECONDS=0'
export TEST_INGEST_HEALTH_CODE=502
deploy railway 2>/dev/null
expect_failure "an unhealthy ingestion origin blocks the route" 'ingestion origin did not become reachable' deploy update
STATE=$(state)
check "the Worker route remains absent during failed bootstrap" '[.routes[] | select(.script == "relay-daemon-ingest")] | length == 0'
unset TEST_INGEST_HEALTH_CODE
deploy up 2>"$WORK/ingest.log" || { cat "$WORK/ingest.log"; exit 1; }
deploy update 2>>"$WORK/ingest.log" || { cat "$WORK/ingest.log"; exit 1; }
API_ID=$(state | jq -r '.projects[].services | to_entries[] | select(.value.name == "relay-backend") | .key')
curl -fsS -H 'Authorization: Bearer test-railway-token' -H 'Content-Type: application/json' \
  "http://127.0.0.1:$PORT/graphql/v2" --data-binary "$(jq -nc --arg id "$API_ID" \
  '{query:"mutation VariablesUpsert { variableCollectionUpsert }",variables:{input:{serviceId:$id,skipDeploys:true,variables:{
    RELAY_TASK_SCHEDULER_INTERVAL_SECONDS:"25",RELAY_DB_POOL_SIZE:"40",RELAY_CONNECTIONS_GITHUB_CLIENT_ID:"id",
    RELAY_CONNECTIONS_GITHUB_CLIENT_SECRET:"secret",RELAY_CONNECTIONS_GITHUB_CALLBACK_URL:"https://api.get-relay.cc/api/v1/connections/callback/github",
    RELAY_CONNECTIONS_ENCRYPTION_KEY:"existing"}}}}')" >/dev/null
write_config 'DAEMON_INGEST_DOMAIN=ingest.get-relay.cc
RELAY_WAITLIST_ENABLED=0'
deploy config 2>>"$WORK/ingest.log" || { cat "$WORK/ingest.log"; exit 1; }
STATE=$(state)
INGEST=$(svc relay-daemon-ingest)
check "config shares Railway-only credentials and scheduler settings" "[$WORKER, $INGEST] | all(.variables.RELAY_CONNECTIONS_GITHUB_CLIENT_SECRET == \"\${{relay-backend.RELAY_CONNECTIONS_GITHUB_CLIENT_SECRET}}\" and .variables.RELAY_TASK_SCHEDULER_INTERVAL_SECONDS == \"\${{relay-backend.RELAY_TASK_SCHEDULER_INTERVAL_SECONDS}}\")"
check "config preserves ingest overrides" "$INGEST | .variables.RELAY_HTTP_ROLE == \"daemon-ingest\" and .variables.RELAY_WAITLIST_ENABLED == \"\${{relay-backend.RELAY_WAITLIST_ENABLED}}\""
check "ingestion uses the pinned source and has a distinct connection budget" \
  "$INGEST | .config.preDeployCommand == [] and .deployments[0].commitSha == \"$SOURCE_COMMIT\" and (.variables | .DATABASE_URL == \"\${{relay-backend.DATABASE_URL}}\" and .RELAY_HTTP_ROLE == \"daemon-ingest\" and .RELAY_DB_POOL_SIZE == \"8\" and .RELAY_DB_MAX_OVERFLOW == \"0\")"
check "the ingress origin is DNS-only and the API route is installed" \
  'any(.dns[]; .name == "ingest.get-relay.cc" and .proxied == false) and any(.routes[]; .pattern == "api.get-relay.cc/api/v1/daemon-nodes/*" and .script == "relay-daemon-ingest")'
check "the Worker uses an origin-lock secret binding" \
  '.workers["relay-daemon-ingest"].metadata | any(.bindings[]; .name == "RELAY_INGEST_EDGE_SECRET" and .type == "secret_text" and (.text | length) == 64)'
OLD_SECRET=$(state | jq -r "$BACKEND | .variables.RELAY_EDGE_SECRET")
write_config "DAEMON_INGEST_DOMAIN=ingest.get-relay.cc
RELAY_EDGE_SECRET=$OLD_SECRET,new-secret"
deploy config 2>>"$WORK/ingest.log"
deploy cloudflare 2>>"$WORK/ingest.log"
write_config 'DAEMON_INGEST_DOMAIN=ingest.get-relay.cc
RELAY_EDGE_SECRET=new-secret'
deploy config 2>>"$WORK/ingest.log"
STATE=$(state)
check "rotation refreshes the ingest Worker binding" '.workers["relay-daemon-ingest"].metadata | any(.bindings[]; .name == "RELAY_INGEST_EDGE_SECRET" and .text == "new-secret")'
curl -fsS -X POST -H 'Content-Type: application/json' "http://127.0.0.1:$PORT/__remove_service" -d '{"name":"relay-daemon-ingest"}' >/dev/null
write_config
deploy cloudflare 2>"$WORK/ingest-rollback.log" || { cat "$WORK/ingest-rollback.log"; exit 1; }
STATE=$(state)
check "rollback removes only the ingestion route" \
  'any(.routes[]; .script == "relay-web") and all(.routes[]; .script != "relay-daemon-ingest")'

rm "$WORK/bin/curl"
unset TEST_PROBE_CODE

echo "--- branch resolution without a network connection"
resolved=$(
  . "$TESTS_DIR/../lib/common.sh"
  . "$TESTS_DIR/../lib/railway.sh"
  unset RAILWAY_DEPLOY_COMMIT
  GITHUB_REPO=droxer/Relay
  GITHUB_BRANCH=release
  git() {
    [ "$*" = 'ls-remote --exit-code https://github.com/droxer/Relay.git refs/heads/release' ] || return 1
    printf 'abcdefabcdefabcdefabcdefabcdefabcdefabcd\trefs/heads/release\n'
  }
  railway_release_commit
)
STATE=$(jq -nc --arg sha "$resolved" '{sha: $sha}')
check "release resolves the configured branch head" '.sha == "abcdefabcdefabcdefabcdefabcdefabcdefabcd"'

echo
if [ "$FAILURES" -gt 0 ]; then
  echo "$FAILURES check(s) failed"
  exit 1
fi
echo "all checks passed"
