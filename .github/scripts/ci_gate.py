"""Check every selected suite, including jobs skipped by a failed dependency."""

import json
import os


def failures(needs: dict, event: str) -> list[str]:
    outputs = needs["changes"]["outputs"]
    full = event in {"workflow_dispatch", "schedule"}
    selected = set()
    for suite in ("python", "typescript", "web", "concurrency"):
        value = outputs.get(suite)
        if value not in ("true", "false") or (full and value != "true"):
            return [f"Invalid {suite} selection for {event}: {value!r}"]
        if value == "true":
            selected.add(suite)

    web = "web" in selected
    concurrency = "concurrency" in selected
    required = {
        "changes": True,
        "lint": True,
        "audit": True,
        "devbox": "typescript" in selected,
        "typescript-tests": web or "typescript" in selected,
        "python-tests": "python" in selected,
        "web-build": web or concurrency,
        "web-usability": web,
        "web-performance": web,
        "web-recovery": web,
        "concurrency-e2e": concurrency,
    }
    errors = []
    for job in sorted(required.keys() | needs.keys()):
        result = needs.get(job, {}).get("result")
        if result != "success" and not (result == "skipped" and required.get(job) is False):
            errors.append(f"{job}: {result or 'missing'}")
    return errors


if __name__ == "__main__":
    problems = failures(json.loads(os.environ["CI_NEEDS"]), os.environ["GITHUB_EVENT_NAME"])
    if problems:
        raise SystemExit("\n".join(problems))
