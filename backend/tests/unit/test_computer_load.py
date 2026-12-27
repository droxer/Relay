import asyncio
import json

from relay.computer import load


def test_replica_rejects_bad_or_late_messages_and_bounds_readings(monkeypatch):
    node = {"userId": "owner", "id": "pc", "credentialVersion": 1}
    other = {**node, "id": "other"}
    sample = {"cpuPercent": 0, "usedBytes": 5, "totalBytes": 10}
    monkeypatch.setattr(load, "MAX_KEYS", 1)
    monkeypatch.setattr(load, "now_ms", lambda: 40_000)

    async def scenario():
        origin = load.ComputerLoads()
        replica = load.ComputerLoads()
        key = load._key(node)
        message = origin.publish(key, sample)
        replica.accept(message)
        for stamp in (0, 39999, 40001):
            replica.accept(load.PREFIX + json.dumps([key, stamp, {**sample, "cpuPercent": 99}]))
        for value in ("", "[]", "invalid", '["k", 1, null]', "{" * 513):
            replica.accept(load.PREFIX + value)
        assert replica.read(node) == {**sample, "ageMs": 0}
        assert replica.read({**node, "userId": "other"}) is None
        assert replica.read({**node, "credentialVersion": 2}) is None
        replica.accept(origin.publish(load._key(other), sample))
        assert replica.read(node) is None
        assert replica.read(other)
        replica.close()
        origin.close()
        assert replica.read(other) is None
        monkeypatch.setattr(load, "TTL_MS", 5)
        timer_cache = load.ComputerLoads()
        timer_cache.accept(message)
        await asyncio.sleep(0.025)
        assert timer_cache.read(node) is None

    asyncio.run(scenario())


def test_load_watch_is_owner_scoped_coalesced_and_expires(monkeypatch):
    async def scenario():
        now = 100_000
        monkeypatch.setattr(load, "now_ms", lambda: now)
        origin = load.ComputerLoads()
        replica = load.ComputerLoads()
        message = origin.watch("owner-abc")
        assert message and "owner-abc" not in message
        replica.accept(message)
        assert replica.watched("owner-abc")
        assert not replica.watched("owner-xyz")
        now += 5_000
        assert not replica.watch("owner-abc")
        now += 30_000
        replica.accept(message)
        assert not replica.watched("owner-abc")
        assert replica.watch("owner-abc")
        replica.close()
        origin.close()
        assert not replica.watched("owner-abc")

    asyncio.run(scenario())
