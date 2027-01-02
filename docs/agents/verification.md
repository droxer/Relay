# Verification and handoff

For behavior changes, add or update focused tests and run `npm test`.
For web changes also run `make test-e2e` (builds the export, then the Playwright
suite incl. the load/render budgets in `web/e2e/performance.spec.ts`).
For phone layout or touch changes also run `npm run test:phone -w web`: the
same layout contracts (`web/e2e/surfaceLayout.spec.ts`) on WebKit as an iPhone
and Chromium as an Android phone, against the already-built export.

The backend suite runs under pytest-xdist by default (`addopts` in
`backend/pyproject.toml`: `-n 2 --dist loadfile`, two workers, a
file's tests kept together). Every test owns its `tmp_path`, its SQLite file,
or its own Postgres schema, so parallel workers do not collide. Run it with
`make backend-test` or `uv run --project backend --extra dev pytest backend/tests`;
add `-n0` for a serial run when debugging a failure that only appears under
load.

Before handing off, check:

1. TypeScript compiles.
2. Existing backend, handoff, provider, daemon, supervisor, and web tests pass.
3. Terminal rendering tests still prove Claude/Codex JSONL is not printed raw.
4. Pi command generation remains compatible with old and new Pi CLI versions.
5. For daemon-affecting changes, verify the diff includes a higher `relay-daemon`
   version and the same new version in the lockfile. Report the old and new
   versions at handoff.

Test focus:

- `packages/relay-core/tests/handoff.test.ts`: prompt construction, stream
  rendering, and regression guards — must continue to prove no raw JSONL leaks
  through and that review prompts/commands omit verdict markers and feedback
  injection.
- `packages/relay-daemon/tests/daemon.test.ts`: daemon registration, command
  polling, and agent execution.
- `backend/tests/`: Python controller, event store behavior, HTTP API,
  backend and daemon registry (auth, persistence, revival, cancellation), task
  scheduler/routine promotion, dashboard endpoints, and session token usage.
- `web/tests/status.test.ts`: web daemon-node status derivation and local-node
  claiming behavior.
- `web/tests/agentStream.test.ts`, `web/tests/messageBlock.test.ts`,
  `web/tests/tokenUsage.test.ts`, `web/tests/agentsPage.test.ts`,
  `web/tests/workspaceHome.test.ts`: web component and utility unit tests.

Tests use Node's built-in `node:test` runner with `describe`/`it`; a vitest
pass over the same files surfaces a spurious "No test suite found" line but
real assertions are reported correctly under either runner.

## Verification by Surface

Run the narrowest relevant test first, then the complete suites before handoff.

```bash
# Python backend
UV_CACHE_DIR=.uv-cache uv run --project backend --extra dev pytest backend/tests/path/to/test.py -q

# Compile TypeScript tests and run selected built tests
npx tsc -p packages/tsconfig.json
node --test dist/web/tests/status.test.js

# Production web type/build check
npm run build -w web

# Full repository suites
npm run test:py
npm run test:ts

# Database migration
make backend-migrate

# Repository hygiene
git diff --check
```

Use the owning test area:

- `backend/tests/api/` for HTTP authorization and response behavior;
- `backend/tests/unit/` for stores, controllers, migrations, and schedulers;
- `packages/*/tests/` for protocol, daemon, supervisor, and chat behavior;
- `web/tests/` for cache merges, domain utilities, rendering contracts, and
  source-level UI invariants;
- [Project Bot Task recovery](../guides/project-bot.md#task-recovery) in
  [backend recovery tests](../../backend/tests/api/test_project_task_recovery.py)
  and [browser settings tests](../../web/e2e/projectManager.spec.ts). Check
  manual intervention, duplicate delivery, permission changes and retry limits.
- `backend/tests/unit/test_schema_drift.py` for migrated PostgreSQL schema
  versus SQLAlchemy metadata.

## GitHub Actions

The `CI passed` job checks the results of every suite selected by
`.github/scripts/ci_changes.py`. When adding a job, include it in the gate's
`needs` list and update `.github/scripts/ci_gate.py` and its tests. Run
`actionlint` and `python3 -m unittest discover -s .github/scripts` locally.
Manual runs and the nightly run at 18:23 UTC select every surface. Every web
run includes the full phone, PWA and browser recovery suites. `PERFORMANCE_SPECS`
splits Chromium tests between the performance and recovery jobs. Visual tests
run on macOS. React coverage enforces the four 80% thresholds on the files
listed in `web/vitest.config.ts`. The npm audit blocks high and critical
findings. The Python audit checks all locked extras.

### Performance and Agent runtime checks

- Run `npm run test:e2e -w web -- performance.spec.ts` to check browser
  budgets, including Tasks and Automations startup bytes and React commits.
- With a disposable local PostgreSQL database, set
  `RELAY_BENCHMARK_DATABASE_URL` as in the [workload guide](../guides/backend-operations.md).
  Run `uv run --project backend --extra dev python backend/tests/benchmarks/control_plane.py --scales 1 --requests 160 --output /tmp/control-plane.json`
  and `python3 .github/scripts/check_performance.py /tmp/control-plane.json`.
  Python shard one saves the report for 14 days. Inspect query counts and
  p95 latency per route before changing a budget.
- After `npm run build:computer`, run
  `uv run --project backend --extra dev node .github/scripts/check_runtimes.mjs`
  to compare the backend and daemon registries and validate native launch plans.
  Each runtime must render 5,000 fragmented events in order within 200 ms of
  CPU time without leaking raw JSON into the terminal.
- Run `docker build -f dockerfile -t relay-ci-devbox .` followed by
  `docker run --rm -i --network none --user agent relay-ci-devbox node --input-type=module < .github/scripts/check_devbox.mjs`
  to check the pinned Claude, Codex and Pi CLI options without signing in.

### Branch protection

The main branch ruleset in `.github/main-ruleset.json` is a GitHub API
payload requiring an up-to-date branch and `CI passed`. Committing it does
not change live protection. Inspect the active settings with
`gh api repos/droxer/Relay/rules/branches/main`. Changes to the live ruleset
require explicit authorization.
