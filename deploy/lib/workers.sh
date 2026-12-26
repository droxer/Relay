# The web UI on Cloudflare Workers static assets (WEB_HOSTING=workers): the
# export is served from every Cloudflare location instead of one Railway
# region. See deployment-cloudflare.md § 8.

workers_enabled() {
  [ "$WEB_HOSTING" = workers ]
}

# workers_build_export <dest-dir> <runtime-dir>. Builds the static export of the release
# commit inside Docker, from web/Dockerfile's build stage, so the remote
# source never runs on this machine — the same isolation Railway's builder
# gives the backend. Nothing from the working tree is used.
workers_build_export() (
  set -euo pipefail
  require_cmd git docker
  local dest=$1 runtime=$2 temporary image container name
  temporary=$(mktemp -d)
  trap 'rm -rf "$temporary"; [ -z "${container:-}" ] || docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
  mkdir -p "$runtime"
  for name in worker.js _headers; do
    git --git-dir="$RELEASE_SOURCE" show "$RELEASE_COMMIT:deploy/workers/$name" > "$runtime/$name" \
      || die "release $RELEASE_COMMIT is missing deploy/workers/$name"
  done
  # Only the local exporter can use portable BuildKit cache IDs. Railway
  # requires literal service IDs in its Dockerfile, so keep that file intact.
  local cached="$temporary/RelayWeb.cached"
  git --git-dir="$RELEASE_SOURCE" show "$RELEASE_COMMIT:web/Dockerfile" |
    sed -e 's|^RUN npm ci |RUN --mount=type=cache,id=relay-web-npm,target=/root/.npm,sharing=locked npm ci |' \
        -e 's|^RUN npm run build -w web$|RUN --mount=type=cache,id=relay-web-next,target=/build/web/.next/cache,sharing=locked npm run build -w web|' > "$cached"
  git --git-dir="$RELEASE_SOURCE" archive --format=tar --add-file="$cached" "$RELEASE_COMMIT" \
    | docker build --quiet -f RelayWeb.cached --target build \
      --build-arg "NEXT_PUBLIC_RELAY_API_ORIGIN=$API_ORIGIN" \
      --build-arg "NEXT_PUBLIC_RELAY_SITE_URL=$WEB_ORIGIN" \
      --build-arg "NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=${RELAY_CHANNELS_ENABLED:-0}" \
      --build-arg "RELAY_BUILD_ID=$RELEASE_COMMIT" \
      --iidfile "$temporary/image" - >&2 \
    || die "web export build failed for $RELEASE_COMMIT"
  image=$(cat "$temporary/image")
  container=$(docker create "$image")
  docker cp "$container:/build/web/out" "$dest" >&2 || die "could not copy the web export out of $image"
  [ -f "$dest/index.html" ] || die "the web export for $RELEASE_COMMIT has no index.html"
)

# workers_publish <zone-id> <export-dir> <runtime-dir>. Uploads the export, then routes the
# web host to the Worker. The route comes second, so a first deploy never
# points traffic at a Worker that does not exist yet.
workers_publish() {
  local zone=$1 dir=$2 runtime=$3 account
  account=$(cf_zone_account_id)
  CLOUDFLARE_API_TOKEN=$CLOUDFLARE_API_TOKEN python3 "$DEPLOY_DIR/workers_deploy.py" \
    --api-url "$CLOUDFLARE_API_URL" --account "$account" --script "$WORKERS_SCRIPT" \
    --assets "$dir" --worker "$runtime/worker.js" --headers "$runtime/_headers" \
    --api-origin "$API_ORIGIN" \
    || die "publishing Worker $WORKERS_SCRIPT failed"
  cf_ensure_worker_route "$zone" "$WEB_DOMAIN/*" "$WORKERS_SCRIPT"
}
