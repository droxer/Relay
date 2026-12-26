#!/usr/bin/env bash
set -euo pipefail
DEPLOY_DIR=$(cd "$(dirname "$0")/.." && pwd)
. "$DEPLOY_DIR/lib/common.sh"
. "$DEPLOY_DIR/lib/release.sh"
. "$DEPLOY_DIR/lib/workers.sh"
. "$DEPLOY_DIR/lib/railway.sh"
. "$DEPLOY_DIR/lib/image.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git init -q "$work/src"
cd "$work/src"
mkdir -p web backend docs packages/relay-core
RELEASE_SOURCE=$PWD/.git
DEPLOY_STATE_DIR=$work/state
RAILWAY_API_URL=test PROJECT_ID=project ENVIRONMENT_ID=production GITHUB_REPO=test/repo
WEB_HOSTING=workers WORKERS_SCRIPT=web WEB_ORIGIN=https://example.invalid API_ORIGIN=https://api.example.invalid
DAEMON_INGEST_DOMAIN=ingest.example.invalid DAEMON_INGEST_WORKER=ingest
api_live=api1 worker_live=worker1 ingest_live=ingest1 web_live=
web_route_ready=true ingest_route_ready=true scope=auto
curl() { printf '{"buildId":"%s"}' "$version"; }
change() {
  echo changed >> "$1"
  git add .
  git -c user.name=test -c user.email=test@example.invalid commit -qm change
  RELEASE_COMMIT=$(git rev-parse HEAD)
}
plan() {
  run_backend=true run_web=true
  release_plan
  [ "$run_web/$run_backend" = "$1" ] || die "expected web/backend $1, got $run_web/$run_backend"
}
change web/index
plan true/true
version=$RELEASE_COMMIT web_live=$RELEASE_COMMIT
save_release
plan false/false
change docs/notes.md
plan false/false
change web/index
plan true/false
version=$RELEASE_COMMIT web_live=$RELEASE_COMMIT
save_release
change backend/api.py
plan false/true
api_live=api2
save_release
plan false/false
worker_live=rollback plan false/true
version=missing plan true/false
RELAY_CHANNELS_ENABLED=1 plan true/false
ingest_route_ready=false plan false/true
change packages/relay-core/index.ts
plan true/true
scope=--web plan true/false
scope=--backend plan false/true
scope=--full plan true/true
change unknown
plan true/true
echo "ok    incremental releases check both live versions, shared inputs, drift and forced scopes"

BACKEND_SERVICE=api BACKEND_ID=a WORKER_SERVICE=worker WORKER_ID=w
DAEMON_INGEST_SERVICE=ingest DAEMON_INGEST_ID=i WEB_SERVICE=web
RELAY_BACKEND_IMAGE_REPO=ghcr.io/test/relay
release_workspace=$work
expected_digest=sha256:$(printf '%064d' 1)
docker() {
  [[ "$*" = "buildx build --platform linux/amd64 --push -f backend/Dockerfile --tag $RELAY_BACKEND_IMAGE_REPO:$RELEASE_COMMIT "* ]] || return 1
  tar -tf - >/dev/null
  echo build >> "$work/order"
  printf '{"containerimage.digest":"%s"}' "$expected_digest" > "$work/image.json"
}
gql() {
  local id
  id=$(jq -r .s <<<"$2")
  case "$1" in
    *'mutation ImageSource'*)
      [ "$(jq -r .input.source.image <<<"$2")" = "$RELAY_BACKEND_IMAGE_REPO@$expected_digest" ] || return 1
      echo "pin $id" >> "$work/order"
      echo '{"serviceInstanceUpdate":true}' ;;
    *'mutation DeployImage'*)
      echo "deploy $id" >> "$work/order"
      printf '{"serviceInstanceDeployV2":"id-%s"}' "$id" ;;
    *) return 1 ;;
  esac
}
railway_wait_deployment() {
  [ "$3" = "id-$2" ] || return 1
  echo "wait $2" >> "$work/order"
  [ "$2" != "${failed:-}" ]
}
prepare_backend_image
api_live=$(railway_deploy_service api a)
railway_wait_deployment api a "$api_live"
release_dependents
printf '%s\n' build 'pin a' 'deploy a' 'wait a' 'pin w' 'deploy w' 'pin i' 'deploy i' 'wait w' 'wait i' > "$work/expected"
cmp "$work/order" "$work/expected"
if failed=w release_dependents 2>/dev/null; then exit 1; fi
if failed=i release_dependents 2>/dev/null; then exit 1; fi
echo "ok    one digest, API readiness first, overlapping deployments and both failure paths"
