"""Gate the scale-one PostgreSQL probe on work per request and tail latency."""

import json
import sys
from pathlib import Path

# Measured on a migrated database. Allow one extra query for cached metrics
# and broad timing headroom for shared runners. Query counts catch N+1 reads
# even on machines fast enough to stay under the latency ceiling.
QUERY_LIMITS = {
    "threads": 5,
    "tasks": 3,
    "automations": 5,
    "workspaceActivity": 3,
    "issues": 6,
    "artifacts": 1,
    "sessionMetrics": 2,
    "tokenMetrics": 2,
}
P95_MS = {1: 200, 8: 1000, 16: 2000}


def failures(report):
    (dataset,) = report["datasets"]
    phases = dataset["phases"]
    if dataset["scale"] != 1 or [p["concurrency"] for p in phases] != [1, 8, 16, 16]:
        return ["Expected scale 1 and all four workload phases"]
    errors = []
    for index, phase in enumerate(phases):
        concurrency = phase["concurrency"]
        label = f"phase {index + 1} (concurrency {concurrency})"
        requests = phase["requests"]
        if requests < 160 or phase["statusCounts"] != {"200": requests}:
            errors.append(f"{label}: incomplete or unsuccessful workload")
        if set(phase["operations"]) != set(QUERY_LIMITS):
            errors.append(f"{label}: unexpected set of routes")
        for name, limit in QUERY_LIMITS.items():
            if name not in phase["operations"]:
                continue
            op = phase["operations"][name]
            latency = op["latencyMs"]
            samples = latency["samples"]
            if samples < 20 or op["queries"] > limit * samples:
                errors.append(
                    f"{label} {name}: {op['queries']} queries for {samples} samples (limit {limit}/request)"
                )
            if not 0 < latency["p95"] <= P95_MS[concurrency]:
                errors.append(
                    f"{label} {name}: p95 {latency['p95']} ms exceeds budget {P95_MS[concurrency]} ms"
                )
    return errors


if __name__ == "__main__":
    problems = failures(json.loads(Path(sys.argv[1]).read_text()))
    if problems:
        raise SystemExit("\n".join(problems))
