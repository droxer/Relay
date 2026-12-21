"""The per-process limiter: blocking, and forgetting expired client windows."""

from __future__ import annotations

import pytest
from relay.security import rate_limit
from relay.security.rate_limit import AuthRateLimiter


def test_blocks_after_the_allowed_attempts() -> None:
    limiter = AuthRateLimiter(attempts=2, window_seconds=60)
    assert limiter.consume("ip") is None
    assert limiter.consume("ip") is None
    assert limiter.consume("ip") > 0


def test_expired_windows_are_pruned(monkeypatch: pytest.MonkeyPatch) -> None:
    clock = [1000.0]
    monkeypatch.setattr(rate_limit.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(rate_limit, "_PRUNE_THRESHOLD", 3)
    limiter = AuthRateLimiter(attempts=1, window_seconds=10)
    for key in ("a", "b", "c"):
        limiter.consume(key)
    clock[0] += 11

    limiter.consume("d")

    assert set(limiter._windows) == {"d"}


def test_pruning_is_bounded_and_preserves_live_windows(monkeypatch):
    clock = [1.0]
    monkeypatch.setattr(rate_limit.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(rate_limit, "_PRUNE_THRESHOLD", 3)
    limiter = AuthRateLimiter(attempts=1, window_seconds=10)
    for i in range(500):
        limiter.consume(str(i))
    clock[0] += 5
    limiter.reset("0")
    limiter.consume("0")
    clock[0] += 6
    assert limiter.consume("0") == 4
    # A burst expiring together must not make one request clean up every key.
    assert 1 < len(limiter._windows) < 500
    for _ in range(500):
        assert limiter.consume("0") == 4
    assert len(limiter._windows) < 3
    assert limiter.retry_after("0") == 4
