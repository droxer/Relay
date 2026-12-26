"""Release failure and configuration regressions, with external operations stubbed."""
import subprocess
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1] / "deploy.sh"


class ReleaseTests(unittest.TestCase):
    def run_shell(self, script):
        # Load the real orchestration functions without invoking the CLI main.
        source = DEPLOY.read_text().removesuffix('main "$@"\n')
        source = source.replace('DEPLOY_DIR=$(cd "$(dirname "$0")" && pwd)',
                                f'DEPLOY_DIR="{DEPLOY.parent}"')
        result = subprocess.run(["bash", "-c", source + "\n" + script],
                                text=True, capture_output=True, check=False)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_connections_reach_api_and_worker_without_rotating_key(self):
        self.run_shell('''
POSTGRES_SERVICE=db API_ORIGIN=https://api.example.com WEB_ORIGIN=https://example.com
COOKIE_DOMAIN=.example.com RELAY_ADMIN_TOKEN=test RELAY_EDGE_SECRET=test BACKEND_SERVICE=api
export RELAY_CONNECTIONS_GMAIL_CLIENT_ID=client RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET=secret
export RELAY_CONNECTIONS_GMAIL_CALLBACK_URL=$API_ORIGIN/api/v1/connections/callback/gmail
export RELAY_CONNECTIONS_ENCRYPTION_KEY=local RELAY_CONNECTIONS_UNKNOWN=ignore
fresh=$(backend_variables '{}')
jq -e '.RELAY_CONNECTIONS_GMAIL_CLIENT_ID == "client" and
       .RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET == "secret" and
       .RELAY_CONNECTIONS_GMAIL_CALLBACK_URL == "https://api.example.com/api/v1/connections/callback/gmail" and
       .RELAY_CONNECTIONS_ENCRYPTION_KEY == "local" and (has("RELAY_CONNECTIONS_UNKNOWN") | not)' <<<"$fresh"
worker_variables "$fresh" '{}' | jq -e '.RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET == "${{api.RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET}}"'
backend_variables '{"RELAY_CONNECTIONS_ENCRYPTION_KEY":"existing"}' |
  jq -e 'has("RELAY_CONNECTIONS_ENCRYPTION_KEY") | not'
backend_variables '{"RELAY_CONNECTIONS_ENCRYPTION_KEY":"  "}' |
  jq -e '.RELAY_CONNECTIONS_ENCRYPTION_KEY == "local"'
unset RELAY_CONNECTIONS_ENCRYPTION_KEY
if backend_variables '{"RELAY_CONNECTIONS_ENCRYPTION_KEY":""}' >/dev/null; then exit 1; fi
if backend_variables '{}' >/dev/null; then exit 1; fi
unset RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET
RAILWAY_API_TOKEN=test CLOUDFLARE_API_TOKEN=test CLOUDFLARE_ZONE=example.com
WEB_DOMAIN=example.com API_DOMAIN=api.example.com WORKER_SERVICE=worker WEB_SERVICE=web
WEB_HOSTING=workers WORKERS_SCRIPT=relay GITHUB_REPO=test/repo
if message=$(validate_config 2>&1); then exit 1; fi
grep -q RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET <<<"$message"
''')

    def test_update_checks_worker_channel_settings(self):
        self.run_shell('''
BACKEND_ID=api WORKER_ID=worker WORKER_SERVICE=relay-worker
api='{"RELAY_CHANNELS_ENABLED":"1","RELAY_CHAT_SECRET_KEY":"sample-key"}'
railway_variables() {
  [ "$2" = rendered ] || return 1
  if [ "$1" = api ]; then echo "$api"; else echo "$worker"; fi
}
for worker in '{}' '{"RELAY_CHANNELS_ENABLED":"1","RELAY_CHAT_SECRET_KEY":"wrong-key"}'; do
  if message=$(verify_worker_channels 2>&1); then exit 1; fi
  grep -q 'deploy.sh config' <<<"$message"
  if grep -q 'sample-key' <<<"$message"; then exit 1; fi
done
worker=$api
verify_worker_channels
api='{}'
worker='{}'
verify_worker_channels
''')

    def test_failed_service_lookup_is_not_an_absent_service(self):
        self.run_shell('''
PROJECT_ID=project
gql() { return 1; }
if id=$(railway_service_id relay-web); then exit 1; fi
gql() { echo '{"project":{"services":{"edges":[]}}}'; }
id=$(railway_service_id relay-web)
[ -z "$id" ]
''')

    def test_update_detects_invalid_railway_mail_despite_valid_local_mail(self):
        self.run_shell('''
resolve_services() { BACKEND_ID=api; }
RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID=acct RELAY_MAIL_CLOUDFLARE_API_TOKEN=valid
RELAY_MAIL_FROM=invite@example.com CLOUDFLARE_ZONE=example.com
railway_variables() {
  [ "$2" = rendered ] || return 1
  echo '{"RELAY_MAIL_CLOUDFLARE_ACCOUNT_ID":"acct","RELAY_MAIL_CLOUDFLARE_API_TOKEN":"expired","RELAY_MAIL_FROM":"invite@example.com"}'
}
mail_token_active() { [ "$RELAY_MAIL_CLOUDFLARE_API_TOKEN" = valid ]; }
verify_deployment() { verify_mail; }
phase_verify update
[ "$VERIFY_FAILURES" = 1 ]
''')

    def test_ingest_route_conflict_stops_railway_hosted_web_release(self):
        self.run_shell('''
GITHUB_REPO=test/repo GITHUB_BRANCH=main WEB_HOSTING=railway API_DOMAIN=api.example.com
BACKEND_SERVICE=api WORKER_SERVICE=worker WEB_SERVICE=web POSTGRES_SERVICE=db
DAEMON_INGEST_SERVICE=ingest DAEMON_INGEST_WORKER=ingest DAEMON_INGEST_DOMAIN=ingest.example.com
railway_release_commit() { echo commit; }
railway_resolve_context() { :; }
railway_service_id() { echo "$1-id"; }
railway_services() { echo '{}'; }
railway_instance() { echo '{"source":{"repo":"test/repo"}}'; }
cf_zone_id() { echo zone; }
cf() { echo '[{"pattern":"api.example.com/api/v1/daemon-nodes/*","script":"foreign"}]'; }
railway_validate_release() { die "unexpected build preflight"; }
if message=$(phase_release update 2>&1); then exit 1; fi
grep -q 'already serves Worker foreign' <<<"$message"
''')

    def test_build_failure_does_not_start_api(self):
        self.run_shell('''
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
release_workspace=$WORK run_web=true run_backend=true
RELEASE_COMMIT=test
BACKEND_SERVICE=api
BACKEND_ID=api-id
require_cmd() { :; }
cf_zone_id() { echo zone; }
railway_deploy_service() { touch "$WORK/deployed"; echo deployment; }
workers_build_export() { exit 1; }
if (release_backend_and_worker); then exit 1; fi
[ ! -e "$WORK/deployed" ]
''')

    def test_config_reuses_only_a_known_serving_digest(self):
        self.run_shell('''
WEB_HOSTING=workers BACKEND_SERVICE=api WORKER_SERVICE=worker WEB_SERVICE=web
RELAY_BACKEND_IMAGE_REPO=ghcr.io/test/backend
digest="$RELAY_BACKEND_IMAGE_REPO@sha256:$(printf '%064d' 1)"
image=$digest
resolve_services() { BACKEND_ID=a; }
railway_service_id() { echo w; }
railway_deployments() { jq -nc --arg image "$image" '[{status:"SUCCESS",image:$image}]'; }
railway_variables() { echo '{}'; }
backend_variables() { echo '{}'; }
mail_disabled_explicitly() { return 1; }
worker_variables() { echo '{}'; }
railway_deploy_image() { [ "$3" = "$digest" ] || return 1; echo "$2-deploy"; }
railway_wait_deployment() { [ "$3" = "$2-deploy" ]; }
health_wait_probe() { :; }
phase_config
image="$RELAY_BACKEND_IMAGE_REPO:latest"
if message=$(phase_config 2>&1); then exit 1; fi
grep -q 'cannot identify the running image digest' <<<"$message"
''')

    def test_release_is_not_a_command(self):
        help_text = subprocess.check_output(["bash", str(DEPLOY), "--help"], text=True, stderr=subprocess.STDOUT)
        self.assertNotIn("deploy.sh release", help_text)

    def test_railway_web_release_refreshes_build_variables(self):
        self.run_shell('''
run_backend=true run_web=true
BACKEND_SERVICE=api
BACKEND_ID=api-id
WEB_SERVICE=web
WEB_ID=web-id
WORKER_SERVICE=worker
WORKER_ID=worker-id
API_ORIGIN=https://new-api.example.com
WEB_ORIGIN=https://new-web.example.com
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
railway_upsert_variables() { printf '%s' "$2" > "$WORK/variables"; }
railway_deploy_service() {
  if [ "$1" = web ]; then
    [ -f "$WORK/variables" ] || exit 1
    jq -e --arg api "$API_ORIGIN" --arg web "$WEB_ORIGIN" \\
      '.NEXT_PUBLIC_RELAY_API_ORIGIN == $api and .NEXT_PUBLIC_RELAY_SITE_URL == $web' \\
      "$WORK/variables" >/dev/null || exit 1
  fi
  echo deployment
}
railway_wait_deployment() { :; }
release_backend_and_web_service
''')


if __name__ == "__main__":
    unittest.main()
