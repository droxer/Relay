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
unset RELAY_CONNECTIONS_ENCRYPTION_KEY
if backend_variables '{}' >/dev/null; then exit 1; fi
unset RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET
RAILWAY_API_TOKEN=test CLOUDFLARE_API_TOKEN=test CLOUDFLARE_ZONE=example.com
WEB_DOMAIN=example.com API_DOMAIN=api.example.com WORKER_SERVICE=worker WEB_SERVICE=web
WEB_HOSTING=workers WORKERS_SCRIPT=relay GITHUB_REPO=test/repo
if message=$(validate_config 2>&1); then exit 1; fi
grep -q RELAY_CONNECTIONS_GMAIL_CLIENT_SECRET <<<"$message"
''')

    def test_build_failure_does_not_start_api(self):
        self.run_shell('''
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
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

    def test_release_is_not_a_command(self):
        help_text = subprocess.check_output(["bash", str(DEPLOY), "--help"], text=True, stderr=subprocess.STDOUT)
        self.assertNotIn("deploy.sh release", help_text)

    def test_railway_web_release_refreshes_build_variables(self):
        self.run_shell('''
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
