"""Check Railway's cache-mount requirements before submitting a build."""
import re
import json
import os
import shlex
import subprocess
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[2]
for dockerfile in (root / "backend/Dockerfile", root / "web/Dockerfile"):
    for mount in re.findall(r"--mount=([^\s]+)", dockerfile.read_text()):
        fields = dict(part.split("=", 1) for part in mount.split(","))
        if fields.get("type") == "cache":
            cache_id = fields.get("id", "")
            assert cache_id.startswith("s/") and "$" not in cache_id, (
                f"{dockerfile.relative_to(root)}: Railway cache mounts require "
                "an explicit literal service-scoped id; omit cache mounts for portable images"
            )
print("ok    Dockerfiles satisfy Railway cache-mount constraints")

backend = (root / "backend/Dockerfile").read_text()
install = backend.index("RUN npm ci")
for package in ("relay-core", "relay-daemon"):
    assert backend.index(f"COPY packages/{package}/package.json ") < install
    assert install < backend.index(f"COPY packages/{package}/ ") < backend.index("RUN npm run build:computer")
assert backend.index("--no-install-project") < backend.index("COPY backend/ ./backend/")
print("ok    backend dependency layers precede client and Python source copies")
profile = json.loads((root / "deploy/services/backend.json").read_text())
# Railway's published schema limits the command array to one entry.
# https://backboard.railway.app/railway.schema.json
for name in ("backend", "worker", "web"):
    commands = json.loads((root / f"deploy/services/{name}.json").read_text())["preDeployCommand"]
    assert isinstance(commands, list) and len(commands) <= 1, (
        f"{name}: Error in preDeployCommand - Invalid input (at most one command)"
    )
assert 'CMD ["relay", "serve-with-worker"]' in backend
assert "RELAY_BACKGROUND_MODE=external" in backend
assert profile["startCommand"] == "relay serve"
worker = json.loads((root / "deploy/services/worker.json").read_text())
assert worker["dockerfilePath"] == "backend/Dockerfile"
assert worker["startCommand"] == "relay worker"
assert worker["preDeployCommand"] == []
assert worker["healthcheckPath"] is None
assert worker["sleepApplication"] is False
assert len(profile["preDeployCommand"]) == 1
assert profile["preDeployCommand"][0].startswith("/bin/sh -c ")
# Exercise the exact configured command without a database: both commands
# must run in order, and a migration failure must prevent queue schema setup.
with tempfile.TemporaryDirectory() as directory:
    work = Path(directory)
    for name in ("alembic", "relay"):
        stub = work / name
        stub.write_text(
            '#!/bin/sh\nprintf "%s\\n" "${0##*/} $*" >> "$COMMAND_LOG"\n'
            + ('exit "$MIGRATION_EXIT"\n' if name == "alembic" else 'exit "$SCHEMA_EXIT"\n')
        )
        stub.chmod(0o755)
    log = work / "commands.log"
    for migration_exit, schema_exit in ((0, 0), (7, 0), (0, 9)):
        log.unlink(missing_ok=True)
        result = subprocess.run(
            shlex.split(profile["preDeployCommand"][0]),
            env={**os.environ, "PATH": f"{work}:{os.environ['PATH']}",
                 "COMMAND_LOG": str(log), "MIGRATION_EXIT": str(migration_exit),
                 "SCHEMA_EXIT": str(schema_exit)},
            check=False, capture_output=True, text=True,
        )
        assert result.returncode == (migration_exit or schema_exit)
        # Railway may keep no deployment logs for a failed pre-deploy; each
        # step names itself, and a failure names the step and its exit code.
        if migration_exit:
            assert f"relay pre-deploy: migrations failed (exit {migration_exit})" in result.stderr
        elif schema_exit:
            assert f"relay pre-deploy: queue-schema failed (exit {schema_exit})" in result.stderr
        else:
            assert "relay pre-deploy: done" in result.stdout
        expected = ["alembic -c backend/alembic.ini upgrade head"]
        if not migration_exit:
            expected.append("relay worker-schema")
        assert log.read_text().splitlines() == expected
print("ok    API deploy prepares the database; the separate worker binds no HTTP port")

web = (root / "web/Dockerfile").read_text()
assert "ARG RELAY_BUILD_ID" in web, "web build must accept the pinned release id"
assert "RELAY_BUILD_ID=$RELAY_BUILD_ID" in web, "Next build must inherit the release id"
assert web.index("ARG RELAY_BUILD_ID") < web.index("RUN npm run build -w web")
print("ok    web Docker build forwards the release id to Next")
