# Local development

The local devbox image is defined in `dockerfile`.

- Install dependencies: `npm install`.
- Build packages: `make build-packages` builds `relay-core`, `relay-daemon`, and `relay-supervisor` only. Full build: `npm run build` (includes `web`).
- Test: `npm test` or `make test` — runs the TypeScript suite and the Python
  backend suite.
- Run one built test file: `node --test dist/packages/relay-core/tests/handoff.test.js`
  after a build. The canonical TypeScript test runner is `node --test` against
  the built JS.
- Run the Python backend: `make backend` (default port `8790`). Serves the
  exported web UI at the root path `/` and starts the background task scheduler
  by default. It first rebuilds the computer installer bundle
  (`backend/relay/computer/daemon.tar.gz`, what `relay update` installs) when
  the client sources are newer; the backend warns at startup when the bundle's
  `capabilities.json` lacks a capability it requires, since every computer it
  installs would read as outdated.
- Run the backend on a second port: `make serve`; default port is `8787`,
  override with `PORT=9000`. Same full application as `make backend`; only the
  port default differs.
- Run a daemon: `make daemon` (registers against `RELAY_BACKEND_URL`, polls for
  commands, and runs agent CLIs inside BoxLite by default; set
  `SANDBOX_MODE=none` for a user-local/manual node that should detect and
  run the current user's host agent installations).
- Run the web UI in dev mode (proxies API to the backend): `make web` (serves on `http://127.0.0.1:5000`).
- Run database migrations: `make backend-migrate` (Alembic; optionally pass `DATABASE_URL=<url>`).

- Stop backend, daemon, and BoxLite processes: `make stop`.

- Install pre-commit hooks: `make pre-commit-install`.
- Run pre-commit hooks on all files: `make pre-commit-run`.
- Lint the backend: `ruff check backend` (config in `backend/pyproject.toml`; also a pre-commit hook). Every blind `except Exception` carries a `noqa: BLE001` reason.
- Type-check the backend: `cd backend && uv run --extra dev mypy` (config in `backend/pyproject.toml`; also a pre-commit hook). It must stay at zero errors.
- Rebuild/export the devbox image only when the image changes: `make run-fresh`.
- Build/check/export devbox pieces manually: `make devbox-image`,
  `make devbox-check`, `make devbox-oci`.

Use separate `make backend`, `make daemon`, and `make web` processes for normal
execution. Do not tell users to run `make run-fresh` unless `dockerfile` or the
devbox image changed.
