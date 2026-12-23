# Deployment and managed Computers

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| Managed computers | `backend/relay/persistence/daemon/managed_nodes.py`, `backend/relay/core/managed_node_policy.py` | managed-node routes and `packages/relay-supervisor/` |

- Cloud computers: BoxLite is only the local-development stand-in (the
  default `local-process` provider); in production a cloud computer is a Fly
  Machine. `RELAY_MANAGED_NODE_PROVIDER=fly-machines` on the backend (set by
  `deploy/deploy.sh`) makes new managed computers Fly Machines, realized by
  the supervisor's `fly-machines` provider (`packages/relay-supervisor/src/fly-machines.ts`,
  configured by `RELAY_FLY_*`); the image is `make cloud-computer-image`. The
  machine is the sandbox, so those nodes run `sandboxMode` `none`
  (`managed_sandbox_mode_for` in `backend/relay/core/managed_node_policy.py`).
  See `docs/guides/deployment.md`.

- Deploy to Railway behind Cloudflare, with the web UI as a Cloudflare Worker:
  `deploy/deploy.sh up` (config in git-ignored `deploy/.env`; see
  `deploy/README.md`). Test it against mock APIs with `deploy/tests/run.sh`.

For large PostgreSQL indexes, use Alembic concurrent index operations inside
an autocommit block and call out the transaction boundary in deployment notes.
