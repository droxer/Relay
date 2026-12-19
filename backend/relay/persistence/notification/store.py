"""A person's notification inbox, plus the watch state that feeds it.

Rows are plain records, not an event log: ordinary notices are written once;
transport incidents update their facts in place while retaining the original
``read_at`` and ``cleared_at``. Clearing hides a notice rather
than deleting it, so replaying a deduplicated notice cannot resurrect it. Task notifications are inserted inside the task
store's own transaction (``insert_notification_rows``), so a completed task and
its notice commit together. Computer notices come from the watcher, which
claims each observed transition through ``notification_watch_state`` with a
compare-and-set, so two backend replicas never announce the same change.

``user_id`` is text without a foreign key on purpose: a notice is written in
the middle of a task write, and an owner id the users table does not hold (a
file-store handle) must never fail that write.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable
from datetime import datetime, timedelta, UTC
from hashlib import sha256
from itertools import batched
from json import dumps
from typing import Any

from sqlalchemy import Text, and_, cast, delete, func, literal_column, or_, select, text, update
from sqlalchemy.dialects.postgresql import insert as postgresql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from ..engine import create_all_tables, shared_engine, store_transaction
from ...core.ids import new_database_id
from ...notifications.rules import DECISION_KINDS, TASK_COMPLETED
from ..tables.notifications import notifications, notification_watch_state, notification_preferences

# The inbox shows recent notices; older ones are pruned by the watcher.
MAX_LIST_LIMIT = 100

# Keep the unfiltered index-only count fast when the user has no muted kinds.
# As in _muted_kinds, only top-level strings in an array can mute a notice.
_POSTGRES_UNREAD_COUNT = text("""
    SELECT CASE WHEN cardinality(muted.kinds) = 0 THEN (
        SELECT count(*) FROM notifications
        WHERE user_id = :user_id AND cleared_at IS NULL AND read_at IS NULL
    ) ELSE (
        SELECT count(*) FROM notifications
        WHERE user_id = :user_id AND cleared_at IS NULL AND read_at IS NULL
          AND kind <> ALL (muted.kinds)
    ) END
    FROM (
        SELECT ARRAY(
            SELECT value #>> '{}'
            FROM notification_preferences
            CROSS JOIN LATERAL jsonb_array_elements(
                CASE WHEN jsonb_typeof(muted_kinds) = 'array' THEN muted_kinds END
            ) AS entry(value)
            WHERE user_id = :user_id AND jsonb_typeof(value) = 'string'
        ) AS kinds
    ) AS muted
""")

type WatchTransition = tuple[str, str | None, str]

class _WatchStateChanged(Exception):
    """Another watcher won a claim, so roll back any other claims in this transaction."""

def _insert_notices(conn: Any, rows: list[dict[str, Any]], *, replace_data: bool = False) -> None:
    now = datetime.now(UTC)
    values: dict[str, dict[str, Any]] = {}
    for row in rows:
        dedupe_key = row["dedupeKey"] if replace_data else row.get("dedupeKey")
        notice_id = (
            str(uuid.uuid5(uuid.NAMESPACE_URL, f"relay.notification/{row['user_id']}/{row['kind']}/{dedupe_key}"))
            if dedupe_key else new_database_id()
        )
        notice = dict(
            id=notice_id, user_id=row["user_id"], kind=row["kind"], data=row["data"],
            created_at=now, read_at=None,
        )
        if replace_data:
            values[notice_id] = notice
        else:
            values.setdefault(notice_id, notice)
    dialect_insert = postgresql_insert if conn.dialect.name == "postgresql" else sqlite_insert
    for batch in batched(sorted(values), 100, strict=False):
        statement = dialect_insert(notifications).values([values[notice_id] for notice_id in batch])
        if replace_data:
            statement = statement.on_conflict_do_update(
                index_elements=[notifications.c.id], set_={"data": statement.excluded.data},
            )
        else:
            statement = statement.on_conflict_do_nothing(index_elements=[notifications.c.id])
        conn.execute(statement)


def insert_notification_rows(conn: Any, rows: list[dict[str, Any]]) -> None:
    """Insert notices once, preserving their original facts and read state."""
    _insert_notices(conn, rows)


def _is_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
    except ValueError:
        return False
    return True


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    return value.isoformat().replace("+00:00", "Z")


def _public(row: Any) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "kind": row["kind"],
        "data": row["data"] or {},
        "createdAt": _iso(row["created_at"]),
        "readAt": _iso(row["read_at"]),
    }


class DatabaseNotificationStore:
    def __init__(self, database_url: str, *, create_schema: bool = False) -> None:
        self.engine = shared_engine(database_url)
        if create_schema:
            create_all_tables(self.engine)

    def add(self, rows: list[dict[str, Any]]) -> None:
        if rows:
            with store_transaction(self.engine) as conn:
                insert_notification_rows(conn, rows)

    def update_incident(self, rows: list[dict[str, Any]]) -> None:
        """Update facts in place, preserving recipient read/clear state."""
        with store_transaction(self.engine) as conn:
            _insert_notices(conn, rows, replace_data=True)

    @staticmethod
    def _visible(user_id: str, muted: list[str]) -> Any:
        clause = and_(notifications.c.user_id == user_id, notifications.c.cleared_at.is_(None))
        return and_(clause, notifications.c.kind.not_in(muted)) if muted else clause

    @staticmethod
    def _owned(user_id: str, ids: list[str] | None) -> list[Any] | None:
        """The caller's uncleared notices named by ``ids`` (all when None), or
        None when no id can name one. Ids belonging to someone else are
        ignored rather than reported."""
        where = [notifications.c.user_id == user_id, notifications.c.cleared_at.is_(None)]
        if ids is None:
            return where
        # Not a uuid cannot name a notice; Postgres would reject the bind.
        ids = [item for item in ids if _is_uuid(item)]
        return [*where, notifications.c.id.in_(ids)] if ids else None

    def list_for_user(self, user_id: str, *, limit: int = 50) -> dict[str, Any]:
        """Recent notices and the unread count, both without muted kinds —
        muting hides, so unmuting a kind brings its notices back."""
        limit = max(1, min(limit, MAX_LIST_LIMIT))
        with store_transaction(self.engine) as conn:
            visible = self._visible(user_id, self._muted_kinds(conn, user_id))
            rows = self._recent_notices(conn, select(notifications), visible, limit)
            unread = self._count_unread(conn, visible)
        return {"notifications": [_public(row) for row in rows], "unreadCount": unread}

    def read_versioned_inbox(
        self, user_id: str, limit: int, matches: Callable[[bytes], bool],
    ) -> tuple[bytes, dict[str, Any] | None]:
        """Check only the visible rows' revisions before fetching their payloads."""
        with store_transaction(self.engine) as conn:
            postgres = conn.dialect.name == "postgresql"
            if postgres:
                # Revision, count and payload must describe the same committed inbox.
                conn.exec_driver_sql("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            visible = self._visible(user_id, self._muted_kinds(conn, user_id))
            unread = self._count_unread(conn, visible)
            projection = (
                select(notifications.c.id, cast(literal_column("notifications.xmin"), Text).label("revision"))
                if postgres else select(notifications)
            )
            rows = self._recent_notices(conn, projection, visible, limit)
            signature = dumps(
                ["inbox-v1", user_id, limit, unread, [dict(row) for row in rows]],
                default=str, sort_keys=True,
            )
            etag = ('W/"' + sha256(signature.encode()).hexdigest()[:32] + '"').encode("ascii")
            if matches(etag):
                return etag, None
            if postgres:
                rows = self._recent_notices(conn, select(notifications), visible, limit)
        return etag, {"notifications": [_public(row) for row in rows], "unreadCount": unread}

    @staticmethod
    def _recent_notices(conn: Any, projection: Any, visible: Any, limit: int) -> Any:
        return conn.execute(projection.where(visible).order_by(
            notifications.c.created_at.desc(), notifications.c.id.desc(),
        ).limit(limit)).mappings().all()

    def count_unread(self, user_id: str) -> int:
        with store_transaction(self.engine) as conn:
            if conn.dialect.name == "postgresql":
                return int(conn.execute(_POSTGRES_UNREAD_COUNT, {"user_id": user_id}).scalar_one())
            return self._count_unread(conn, self._visible(user_id, self._muted_kinds(conn, user_id)))

    @staticmethod
    def _count_unread(conn: Any, visible: Any) -> int:
        return int(conn.execute(
            select(func.count()).select_from(notifications)
            .where(visible, notifications.c.read_at.is_(None))
        ).scalar_one())

    def mark_read(self, user_id: str, ids: list[str] | None) -> None:
        """Mark the given notices read, or every unread one when ``ids`` is None."""
        where = self._owned(user_id, ids)
        if where is None:
            return
        with store_transaction(self.engine) as conn:
            conn.execute(
                update(notifications).where(*where, notifications.c.read_at.is_(None))
                .values(read_at=datetime.now(UTC))
            )

    def clear(self, user_id: str, ids: list[str] | None) -> None:
        """Remove the given notices from the inbox, or all of them when ``ids``
        is None. Muted notices are cleared too: clearing all means all."""
        where = self._owned(user_id, ids)
        if where is None:
            return
        with store_transaction(self.engine) as conn:
            conn.execute(update(notifications).where(*where).values(cleared_at=datetime.now(UTC)))

    def prune(self, before: datetime) -> int:
        with store_transaction(self.engine) as conn:
            return conn.execute(delete(notifications).where(notifications.c.created_at < before, (notifications.c.kind != "computer_transport") | notifications.c.data["recovered"].as_boolean().is_(True))).rowcount

    def muted_kinds(self, user_id: str) -> list[str]:
        with store_transaction(self.engine) as conn:
            return self._muted_kinds(conn, user_id)

    @staticmethod
    def _muted_kinds(conn: Any, user_id: str) -> list[str]:
        value = conn.execute(
            select(notification_preferences.c.muted_kinds)
            .where(notification_preferences.c.user_id == user_id)
        ).scalar_one_or_none()
        return [kind for kind in value if isinstance(kind, str)] if isinstance(value, list) else []

    def set_muted_kinds(self, user_id: str, kinds: list[str]) -> list[str]:
        now = datetime.now(UTC)
        with store_transaction(self.engine) as conn:
            dialect_insert = postgresql_insert if conn.dialect.name == "postgresql" else sqlite_insert
            statement = dialect_insert(notification_preferences).values(
                user_id=user_id, muted_kinds=kinds, updated_at=now,
            )
            conn.execute(statement.on_conflict_do_update(
                index_elements=[notification_preferences.c.user_id],
                set_={"muted_kinds": statement.excluded.muted_kinds, "updated_at": statement.excluded.updated_at},
            ))
        return kinds

    def decision_email_enabled(self, user_id: str) -> bool:
        with store_transaction(self.engine) as conn:
            return conn.scalar(select(notification_preferences.c.decision_email_since)
                               .where(notification_preferences.c.user_id == user_id)) is not None

    def set_decision_email(self, user_id: str, enabled: bool) -> None:
        now = datetime.now(UTC)
        since = now if enabled else None
        prefs = notification_preferences.c
        with store_transaction(self.engine) as conn:
            dialect_insert = postgresql_insert if conn.dialect.name == "postgresql" else sqlite_insert
            statement = dialect_insert(notification_preferences).values(
                user_id=user_id, muted_kinds=[], decision_email_since=since, updated_at=now,
            )
            conn.execute(statement.on_conflict_do_update(
                index_elements=[prefs.user_id],
                set_={"decision_email_since": func.coalesce(prefs.decision_email_since, since) if enabled else None,
                      "updated_at": now},
            ))

    def claim_decision_email(self) -> dict[str, Any] | None:
        """Consume one unread decision notice before calling the mail provider."""
        now = datetime.now(UTC)
        notice, prefs = notifications.c, notification_preferences.c
        with store_transaction(self.engine) as conn:
            row = conn.execute(select(notifications, prefs.muted_kinds)
                .join(notification_preferences, notice.user_id == prefs.user_id)
                .where(notice.created_at >= prefs.decision_email_since,
                       notice.created_at >= now - timedelta(hours=24),
                       notice.decision_email_claimed_at.is_(None), notice.read_at.is_(None), notice.cleared_at.is_(None),
                       notice.kind.in_(DECISION_KINDS),
                       or_(notice.kind != TASK_COMPLETED, notice.data["status"].as_string() == "review"))
                .order_by(notice.created_at, notice.id).limit(1).with_for_update(of=notifications, skip_locked=True)
            ).mappings().first()
            if row is None:
                return None
            claimed = conn.execute(update(notifications).where(
                notice.id == row["id"], notice.decision_email_claimed_at.is_(None),
            ).values(decision_email_claimed_at=now))
            return dict(row) if claimed.rowcount else None

    def watch_states(self, prefix: str) -> dict[str, str]:
        with store_transaction(self.engine) as conn:
            rows = conn.execute(
                select(notification_watch_state.c.subject_key, notification_watch_state.c.state)
                .where(notification_watch_state.c.subject_key.startswith(prefix, autoescape=True))
            ).all()
        return {key: state for key, state in rows}

    def watch_states_for_subjects(self, subjects: set[str]) -> dict[str, str]:
        if not subjects:
            return {}
        state = notification_watch_state.c
        with store_transaction(self.engine) as conn:
            rows = conn.execute(select(state.subject_key, state.state).where(state.subject_key.in_(subjects)))
            return {key: value for key, value in rows}

    def forget_missing_watch_subjects(
        self, live: set[str], prefixes: tuple[str, ...], *, sweep_started: datetime, page_size: int,
    ) -> None:
        state = notification_watch_state.c
        key = state.subject_key
        old = state.updated_at < sweep_started
        base = select(key).where(old, or_(*(key.startswith(prefix, autoescape=True) for prefix in prefixes)))
        after = None
        while True:
            page = base if after is None else base.where(key > after)
            with store_transaction(self.engine) as conn:
                keys = list(conn.scalars(page.order_by(key).limit(page_size)))
                stale = [subject for subject in keys if subject not in live]
                if stale:
                    conn.execute(delete(notification_watch_state).where(old, key.in_(stale)))
            if len(keys) < page_size:
                return
            after = keys[-1]

    def claim_transition(
        self, subject_key: str, previous: str | None, state: str, rows: list[dict[str, Any]],
    ) -> bool:
        """Move ``subject_key`` from ``previous`` (None: never observed) to
        ``state`` and insert ``rows`` in the same transaction. Returns False,
        writing nothing, when another writer moved it first."""
        return self.claim_transitions([(subject_key, previous, state)], rows)

    def claim_transitions(self, transitions: list[WatchTransition], rows: list[dict[str, Any]]) -> bool:
        """Claim all the observations behind a single notice, or none."""
        now = datetime.now(UTC)
        try:
            with store_transaction(self.engine) as conn, conn.begin_nested():
                for subject_key, previous, state in sorted(transitions):
                    if previous is None:
                        dialect_insert = postgresql_insert if conn.dialect.name == "postgresql" else sqlite_insert
                        result = conn.execute(
                            dialect_insert(notification_watch_state)
                            .values(subject_key=subject_key, state=state, updated_at=now)
                            .on_conflict_do_nothing(index_elements=[notification_watch_state.c.subject_key])
                            .returning(notification_watch_state.c.subject_key)
                        )
                    else:
                        result = conn.execute(
                            update(notification_watch_state)
                            .where(notification_watch_state.c.subject_key == subject_key,
                                   notification_watch_state.c.state == previous)
                            .values(state=state, updated_at=now)
                            .returning(notification_watch_state.c.subject_key)
                        )
                    if result.scalar_one_or_none() is None:
                        raise _WatchStateChanged
                insert_notification_rows(conn, rows)
        except _WatchStateChanged:
            return False
        return True
