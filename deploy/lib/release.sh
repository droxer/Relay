# All release state is scoped to phase_release's subshell.
elapsed() { info "$1 took $((SECONDS - $2))s"; }

# Compare complete Git trees, including modes and deletions. Unknown paths
# affect both sides. This also works with shallow, unrelated release commits.
release_inputs() {
  local side=$1
  git --git-dir="$RELEASE_SOURCE" ls-tree -rz "$RELEASE_COMMIT" |
    python3 "$DEPLOY_DIR/release-inputs.py" "$side"
}

release_plan() {
  local key previous='{}' live_web=$web_live
  key=$(printf '%s\n' "$RAILWAY_API_URL" "$PROJECT_ID" "$ENVIRONMENT_ID" "$GITHUB_REPO" "$WEB_ORIGIN" | git hash-object --stdin)
  receipt_dir=${DEPLOY_STATE_DIR:-"$DEPLOY_DIR/../.relay/deploy"}
  receipt="$receipt_dir/$key.json"
  if [ -f "$receipt" ]; then
    previous=$(jq -ce 'select(type == "object")' "$receipt" 2>/dev/null) || previous='{}'
  fi
  web_inputs=$(release_inputs web)
  backend_inputs=$(release_inputs backend)
  web_inputs=$(printf '%s\n' "$web_inputs" "$WEB_HOSTING" "$WORKERS_SCRIPT" "$API_ORIGIN" "${RELAY_CHANNELS_ENABLED:-0}" | git hash-object --stdin)
  backend_inputs=$(printf '%s\n' "$backend_inputs" "$API_ORIGIN" "$DAEMON_INGEST_DOMAIN" "$DAEMON_INGEST_WORKER" "${RELAY_BACKEND_IMAGE_REPO:-}" | git hash-object --stdin)
  next_receipt=$previous
  case $scope in
    --full) ;;
    --web) run_backend=false ;;
    --backend) run_web=false ;;
    auto)
      if workers_enabled && [ "$web_route_ready" = true ] && [ "$previous" != '{}' ]; then
        live_web=$(curl -fsS --max-time 5 "$WEB_ORIGIN/version.json" | jq -er '.buildId | select(test("^[a-f0-9]{40}$"))') || live_web=
      fi
      if [ -n "$live_web" ] && jq -e --arg inputs "$web_inputs" --arg live "$live_web" \
          '.web == {inputs:$inputs, live:$live}' <<<"$previous" >/dev/null; then run_web=false; fi
      if [ -n "$api_live" ] && [ -n "$worker_live" ] && [ -n "$ingest_live" ] && [ "$ingest_route_ready" = true ] &&
          jq -e --arg inputs "$backend_inputs" --arg live "$api_live/$worker_live/$ingest_live" \
          '.backend == {inputs:$inputs, live:$live}' <<<"$previous" >/dev/null; then run_backend=false; fi
      ;;
  esac
  info "Release plan ($scope) web=$run_web backend=$run_backend"
}

save_release() {
  local tmp
  if $run_backend; then
    next_receipt=$(jq -c --arg inputs "$backend_inputs" --arg live "$api_live/$worker_live/$ingest_live" \
      '.backend={inputs:$inputs,live:$live}' <<<"$next_receipt")
  fi
  if $run_web; then
    next_receipt=$(jq -c --arg inputs "$web_inputs" --arg live "$web_live" \
      '.web={inputs:$inputs,live:$live}' <<<"$next_receipt")
  fi
  mkdir -p "$receipt_dir"
  tmp=$(mktemp "$receipt.XXXXXX")
  printf '%s\n' "$next_receipt" > "$tmp"
  mv "$tmp" "$receipt"
}

# Submit both services before waiting. The API migration is complete by
# this point. No edge changes are allowed until both have succeeded.
release_dependents() {
  local started=$SECONDS failures=0 ingest_started=$SECONDS
  worker_live=$(railway_deploy_service "$WORKER_SERVICE" "$WORKER_ID") || return 1
  if daemon_ingest_enabled; then
    ingest_started=$SECONDS
    ingest_live=$(railway_deploy_service "$DAEMON_INGEST_SERVICE" "$DAEMON_INGEST_ID") || failures=1
  fi
  if ! railway_wait_deployment "$WORKER_SERVICE" "$WORKER_ID" "$worker_live"; then
    warn "worker deployment failed; the web UI was not published"
    failures=$((failures + 1))
  fi
  elapsed "$WORKER_SERVICE" "$started"
  if daemon_ingest_enabled && [ -n "$ingest_live" ]; then
    if ! railway_wait_deployment "$DAEMON_INGEST_SERVICE" "$DAEMON_INGEST_ID" "$ingest_live"; then
      warn "daemon ingestion deployment failed; the Worker route was not updated"
      failures=$((failures + 1))
    fi
    elapsed "$DAEMON_INGEST_SERVICE (observed)" "$ingest_started"
  fi
  [ "$failures" = 0 ]
}
