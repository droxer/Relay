"""Select CI suites from the complete push or pull request diff."""

import json
import os
import subprocess
from pathlib import Path


def only_daemon_version_changed(base: str, head: str) -> bool:
    def read_lock(ref: str) -> tuple[dict, str]:
        lock = json.loads(subprocess.check_output(["git", "show", f"{ref}:package-lock.json"]))
        version = lock["packages"]["packages/relay-daemon"].pop("version")
        return lock, version

    try:
        before, old = read_lock(base)
        after, new = read_lock(head)
    except (subprocess.CalledProcessError, ValueError, KeyError, TypeError, AttributeError):
        return False
    return isinstance(old, str) and isinstance(new, str) and old != new and before == after


def changed_paths(event_name: str, event: dict) -> list[str] | None:
    if event_name == "pull_request":
        base = event["pull_request"]["base"]["sha"]
        head = event["pull_request"]["head"]["sha"]
        revision = f"{base}...{head}"
    elif event_name == "push" and event.get("before", "").strip("0"):
        base, head = event["before"], event["after"]
        revision = f"{base}..{head}"
    else:
        return None  # Manual runs and new branches exercise everything.
    try:
        result = subprocess.check_output(
            ["git", "diff", "--name-only", "--no-renames", "-z", revision]
        )
    except subprocess.CalledProcessError:
        return None  # A force push may leave the previous commit unavailable.
    paths = [os.fsdecode(path) for path in result.split(b"\0") if path]
    if "package-lock.json" in paths and "packages/relay-daemon/package.json" in paths:
        # The daemon manifest already selects Python, TypeScript and concurrency.
        if event_name == "pull_request":
            try:
                base = subprocess.check_output(["git", "merge-base", base, head]).decode().strip()
            except subprocess.CalledProcessError:
                return paths
        if only_daemon_version_changed(base, head):
            paths.remove("package-lock.json")
    return paths


def suites(paths: list[str] | None) -> dict[str, bool]:
    common = paths is None or any(
        path.startswith(".github/")
        or path in {"package.json", "package-lock.json", "Makefile", "tsconfig.options.json"}
        for path in paths
    )
    paths = paths or []
    web = common or any(
        path.startswith(("web/", "packages/relay-core/", "tools/vendor/"))
        or path == "packages/tsconfig.json"
        for path in paths
    )
    return {
        "python": common
        or any(
            path.startswith(("backend/", "packages/relay-core/", "packages/relay-daemon/"))
            or path.endswith(".py")
            or path in {"pyproject.toml", "uv.lock", ".python-version"}
            for path in paths
        ),
        "typescript": common
        or any(
            path.startswith(("packages/", "tools/", "devbox/"))
            or path in {"dockerfile", ".dockerignore"}
            for path in paths
        ),
        "web": web,
        "concurrency": web
        or any(
            path.startswith(("backend/relay/", "backend/migrations/", "packages/relay-daemon/src/"))
            or path in {
                "backend/alembic.ini",
                "backend/pyproject.toml",
                "backend/uv.lock",
                "backend/.python-version",
                ".python-version",
                "packages/relay-daemon/package.json",
                "packages/relay-daemon/tsconfig.json",
            }
            for path in paths
        ),
    }


if __name__ == "__main__":
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    selected = suites(changed_paths(os.environ["GITHUB_EVENT_NAME"], event))
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
        for name, enabled in selected.items():
            print(f"{name}={str(enabled).lower()}", file=output)
