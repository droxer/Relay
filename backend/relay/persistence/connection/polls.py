"""Only automation grants with a selected event enter the polling queue."""

from typing import Any

from sqlalchemy import select, update

from ..engine import store_transaction
from ..tables.connections import grants


def poll_status(engine: Any, owner: str, target: str, trigger: dict[str, Any]) -> dict[str, Any]:
    with store_transaction(engine) as conn:
        states = conn.scalars(select(grants.c.poll_state).where(
            grants.c.owner_user_id == owner, grants.c.target_type == "automation", grants.c.target_id == target,
            grants.c.poll_due.is_not(None),
        ))
        state: dict[str, Any] = next((value for value in states if value and value.get("trigger") == trigger), {})
    return {
        "baselineReady": bool(state.get("since")),
        "checkedAt": state.get("checkedAt"),
        "lastErrorAt": state.get("lastErrorAt"),
        "matched": state.get("matched"),
        "filtered": state.get("filtered"),
        "lastRunId": state.get("lastRunId"),
    }


def configure_poll(engine: Any, owner: str, target: str, grant_id: str | None, trigger: dict[str, Any] | None) -> None:
    with store_transaction(engine) as conn:
        scope = (grants.c.owner_user_id == owner, grants.c.target_type == "automation", grants.c.target_id == target)
        for row in conn.execute(select(grants.c.id, grants.c.poll_state).where(*scope).with_for_update()):
            if row.id == grant_id and trigger:
                if (row.poll_state or {}).get("trigger") != trigger:
                    conn.execute(update(grants).where(grants.c.id == row.id).values(poll_due=0, poll_state={"trigger": trigger}))
            elif row.poll_state:
                conn.execute(update(grants).where(grants.c.id == row.id).values(poll_due=None, poll_state=None))


def claim_poll(engine: Any, now: float) -> dict[str, Any] | None:
    with store_transaction(engine) as conn:
        row = conn.execute(select(grants).where(grants.c.poll_due <= now)
            .order_by(grants.c.poll_due, grants.c.id).limit(1).with_for_update(skip_locked=True)).mappings().first()
        if row is None:
            return None
        lease = now + 300
        changed = conn.execute(update(grants).where(grants.c.id == row["id"], grants.c.poll_due == row["poll_due"])
            .values(poll_due=lease))
        return {**row, "lease": lease} if changed.rowcount else None


def finish_poll(conn: Any, row: dict[str, Any], due: float | None, state: dict[str, Any] | None) -> bool:
    claim = (grants.c.id == row["id"], grants.c.poll_due == row["lease"])
    current = conn.scalar(select(grants.c.poll_state).where(*claim).with_for_update())
    if current is None:
        return False
    if state is not None and current.get("lastRunId"):
        state = {**state, "lastRunId": current["lastRunId"]}
    return bool(conn.execute(update(grants).where(*claim)
        .values(poll_due=due, poll_state=state)).rowcount)


def record_poll_run(engine: Any, grant_id: str, trigger: dict[str, Any], run_id: str) -> None:
    with store_transaction(engine) as conn:
        scope = grants.c.id == grant_id
        state = conn.scalar(select(grants.c.poll_state).where(scope).with_for_update())
        if state and state.get("trigger") == trigger:
            conn.execute(update(grants).where(scope).values(poll_state={**state, "lastRunId": run_id}))


def reset_poll(conn: Any, target: str) -> None:
    for row in conn.execute(select(grants.c.id, grants.c.poll_state).where(
        grants.c.target_type == "automation", grants.c.target_id == target, grants.c.poll_due.is_not(None)
    ).with_for_update()):
        conn.execute(update(grants).where(grants.c.id == row.id)
            .values(poll_due=0, poll_state={"trigger": row.poll_state["trigger"]}))
