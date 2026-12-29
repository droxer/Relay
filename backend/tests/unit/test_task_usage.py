from typing import Any

import pytest

from relay.api.bodies import token_usage_field
from relay.tasks.run_usage import task_usage


@pytest.mark.parametrize("price", [True, -0.1, "0.1", float("inf"), float("nan"), 10**400])
def test_bad_price_does_not_drop_valid_counts(price: Any) -> None:
    usage = token_usage_field({"tokenUsage": {"input": 7, "costUsd": price, "costFromProvider": True}})
    assert usage and usage["total"] == 7
    assert "costUsd" not in usage and "costFromProvider" not in usage


def test_task_prices_require_complete_coverage_across_threads() -> None:
    task = {"id": "mine", "ownerUserId": "owner", "linkedSessionIds": ["a", "b", "a", "foreign", "shared"]}
    usage = token_usage_field({"tokenUsage": {"input": 7, "costUsd": 0, "costFromProvider": True}})
    run: dict[str, Any] = {"id": "run", "completedAt": "now", "tokenUsage": usage}
    legacy: dict[str, Any] = {"firstTaskId": "mine", "ownerUserId": "owner", "agentRuns": [run]}
    workflow = {
        "ownerUserId": "owner",
        "workflowRuns": [
            {"taskId": "mine", "attemptResults": [{"runId": "run"}, {"runId": "run"}]},
            {"taskId": "other", "attemptResults": [{"runId": "other"}]},
        ],
        "agentRuns": [run, {**run, "id": "other"}],
    }
    sessions = {
        "a": legacy, "b": workflow, "foreign": {**legacy, "ownerUserId": "another"},
        "shared": {**legacy, "secondTaskId": "other"},
    }
    result = task_usage(task, sessions)
    assert result and result["tokens"]["total"] == 14 and result["runCount"] == 2
    assert result["costUsd"] == 0 and result["costFromProvider"] is True
    legacy["agentRuns"] = [{**run, "tokenUsage": {"input": 1, "total": 1}}]
    mixed = task_usage(task, sessions)
    assert mixed and mixed["reportedRuns"] == 2 and "costUsd" not in mixed
    legacy["agentRuns"] = [{"id": "unknown", "completedAt": "now"}]
    assert task_usage(task, {"a": legacy}) == {"runCount": 1, "reportedRuns": 0}
