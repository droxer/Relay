# Opt in only with an explicit registry destination. Keep the existing
# GitHub source path for installations without a shared image repository.
check_image_source() {
  local name=$1 source repo=${RELAY_BACKEND_IMAGE_REPO:-}
  source=$(jq -r '.source.image // empty' <<<"$2")
  if [ "$name" = "$WEB_SERVICE" ]; then
    [ -z "$source" ] || die "$name has an unexpected image source"
    return
  fi
  if [ -n "$repo" ]; then
    [[ "$repo" =~ ^[a-z0-9.-]+[.][a-z0-9-]+/[a-z0-9._/-]+$ ]] || die "expected a registry host and untagged repository in RELAY_BACKEND_IMAGE_REPO"
  fi
  if [ -n "$source" ]; then
    [ -n "$repo" ] && [[ "$source" = "$repo"@sha256:* ]] || die "$name has an unexpected image source; check RELAY_BACKEND_IMAGE_REPO"
  fi
}

prepare_backend_image() {
  local repo=${RELAY_BACKEND_IMAGE_REPO:-} started=$SECONDS digest
  [ -n "$repo" ] || return 0
  require_cmd docker
  info "Building one backend image for $RELEASE_COMMIT"
  git --git-dir="$RELEASE_SOURCE" archive --format=tar "$RELEASE_COMMIT" |
    docker buildx build --platform linux/amd64 --push -f backend/Dockerfile \
      --tag "$repo:$RELEASE_COMMIT" --metadata-file "$release_workspace/image.json" - >&2 \
    || die "shared backend image build or push failed"
  digest=$(jq -er '."containerimage.digest" | select(test("^sha256:[a-f0-9]{64}$"))' "$release_workspace/image.json") \
    || die "registry did not return an image digest"
  release_image="$repo@$digest"
  elapsed "Shared backend image" "$started"
}

railway_deploy_image() {
  local name=$1 id=$2 image=$3 data
  data=$(gql 'mutation ImageSource($s: String!, $e: String!, $input: ServiceInstanceUpdateInput!) {
    serviceInstanceUpdate(serviceId: $s, environmentId: $e, input: $input)
  }' "$(jq -nc --arg s "$id" --arg e "$ENVIRONMENT_ID" --arg i "$image" \
    '{s:$s,e:$e,input:{source:{image:$i}}}')") || return 1
  jq -e '.serviceInstanceUpdate == true' >/dev/null <<<"$data" || die "cannot pin image for $name"
  data=$(gql 'mutation DeployImage($s: String!, $e: String!) {
    serviceInstanceDeployV2(serviceId: $s, environmentId: $e)
  }' "$(jq -nc --arg s "$id" --arg e "$ENVIRONMENT_ID" '{s:$s,e:$e}')") || return 1
  jq -er '.serviceInstanceDeployV2 | select(type == "string" and length > 0)' <<<"$data" || die "no image deployment ID for $name"
}
