"""Narrow Computer observations, separate from configuration and runtime inventory."""
from __future__ import annotations

from datetime import timedelta
from itertools import batched
from typing import Any

from sqlalchemy import DateTime, case, func, or_, select, update

from ...core.daemon_records import NODE_POLL_DRAINED_AT
from ..db_time import format_db_time, parse_db_time, require_db_time
from ..engine import store_transaction
from .. import sql
from .rows import row_to_node
from .state import DaemonStoreState


OBSERVATION_FIELDS = {
    'id': 'id', 'node_token_hash': 'nodeTokenHash',
    'credential_version': 'credentialVersion', 'status': 'status',
    'retired_at': 'retiredAt', 'last_error': 'lastError',
    'updated_at': 'updatedAt', 'last_seen_at': 'lastSeenAt',
    'last_poll_at': 'lastPollAt',
}
TIME_FIELDS = {'retired_at', 'updated_at', 'last_seen_at', 'last_poll_at', '_observed_at'}


def observation_from_row(row: Any, *, for_poll: bool = False) -> dict[str, Any]:
    return {
        **{wire: format_db_time(row[column]) if column in TIME_FIELDS else row[column]
           for column, wire in OBSERVATION_FIELDS.items()},
        '_observedAt': format_db_time(row['_observed_at']),
        **({'capabilities': row['capabilities'], 'userId': row['user_id'], '_for_poll': True}
           if for_poll else {}),
    }


class NodeObservationRows(DaemonStoreState):
    def _load_identity_columns(self) -> tuple[Any, ...]:
        # Keep the same identity and credential generation as row_to_node,
        # without fetching configuration, runtime details or Agent rows.
        c = self.nodes.c
        return (c.id, c.user_id, c.workspace_id, c.managed_node_id, c.node_location,
                c.credential_version, c.status, c.created_at, c.updated_at)

    def get_load_reporter(self, node_id: str) -> dict[str, Any] | None:
        if sql.names_no_uuid_row(self.engine, node_id):
            return None
        c = self.nodes.c
        statement = select(*self._load_identity_columns(), c.node_token_hash).where(c.id == node_id)
        with store_transaction(self.engine) as conn:
            row = conn.execute(statement).mappings().first()
        return row_to_node(row) if row else None

    def list_load_nodes(self, user_id: str) -> list[dict[str, Any]]:
        c = self.nodes.c
        statement = select(*self._load_identity_columns(), c.last_seen_at, c.last_poll_at, c.retired_at).where(
            c.user_id == user_id, c.node_location == "user-device",
        )
        with store_transaction(self.engine) as conn:
            return [row_to_node(row) for row in conn.execute(statement).mappings()]

    def get_node_liveness(self, node_ids: set[str]) -> dict[str, dict[str, Any]]:
        """Read the fields used by batched Thread execution liveness checks."""
        ids = sorted(node_id for node_id in node_ids if not sql.names_no_uuid_row(self.engine, node_id))
        if not ids:
            return {}
        nodes = self.nodes.c
        statement = select(nodes.id, nodes.status, nodes.last_seen_at)
        with store_transaction(self.engine) as conn:
            return {
                str(node_id): {"id": str(node_id), "status": status, "lastSeenAt": format_db_time(seen)}
                for batch in batched(ids, 500, strict=False)
                for node_id, status, seen in conn.execute(statement.where(nodes.id.in_(batch)))
            }

    def _observation_clock(self, seconds_ago: float = 0) -> Any:
        if self.engine.dialect.name == 'sqlite':
            return func.strftime('%Y-%m-%d %H:%M:%f', 'now', f'-{seconds_ago} seconds', type_=DateTime())
        return func.date_trunc('milliseconds', func.clock_timestamp()) - timedelta(seconds=seconds_ago)

    def _observation_columns(self, *, for_poll: bool = False) -> list[Any]:
        columns = [self.nodes.c[name] for name in OBSERVATION_FIELDS]
        if for_poll:
            columns.extend((self.nodes.c.capabilities, self.nodes.c.user_id))
        return [*columns, self._observation_clock().label('_observed_at')]

    def get_node_observation(self, node_id: str, *, for_poll: bool = False) -> dict[str, Any] | None:
        if sql.names_no_uuid_row(self.engine, node_id):
            return None
        with store_transaction(self.engine) as conn:
            row = conn.execute(select(*self._observation_columns(for_poll=for_poll))
                               .where(self.nodes.c.id == node_id)).mappings().first()
        return observation_from_row(row, for_poll=for_poll) if row else None

    def touch_node_observation(
        self, observed: dict[str, Any], *, interval_seconds: float, polled: bool | None = None,
    ) -> dict[str, Any] | None:
        """CAS an ordinary observation; a skipped update returns fresh control state.

        The database due predicate is shared by all replicas. A recent narrow
        read can avoid attempting an UPDATE at all; it never caches authority
        across requests. Control transitions use the existing synchronous path.
        """
        if interval_seconds < 0 or polled is False:
            raise ValueError('Ordinary observations require a nonnegative interval and no drain transition.')
        clock = parse_db_time(observed.get('_observedAt'))
        if clock is not None:
            cutoff_time = clock - timedelta(seconds=interval_seconds)
            seen = parse_db_time(observed.get('lastSeenAt'))
            poll = parse_db_time(observed.get('lastPollAt'))
            if (seen is not None and seen > cutoff_time
                    and (not polled or observed.get('lastPollAt') == NODE_POLL_DRAINED_AT
                         or (poll is not None and poll > cutoff_time))):
                return observed
        nodes = self.nodes.c
        for_poll = bool(observed.get('_for_poll'))
        now = self._observation_clock()
        cutoff = self._observation_clock(interval_seconds)
        seen_due = or_(nodes.last_seen_at.is_(None), nodes.last_seen_at <= cutoff)
        poll_due = (or_(nodes.last_poll_at.is_(None), nodes.last_poll_at <= cutoff)
                    & nodes.last_poll_at.is_distinct_from(require_db_time(NODE_POLL_DRAINED_AT)))
        values = {'updated_at': now, 'last_seen_at': case((seen_due, now), else_=nodes.last_seen_at)}
        if polled:
            values['last_poll_at'] = case((poll_due, now), else_=nodes.last_poll_at)
        with store_transaction(self.engine) as conn:
            row = conn.execute(
                update(self.nodes).where(
                    nodes.id == observed['id'],
                    nodes.node_token_hash.is_not_distinct_from(observed.get('nodeTokenHash')),
                    nodes.credential_version == observed.get('credentialVersion', 1),
                    nodes.status == observed['status'],
                    nodes.status != 'deleted', nodes.retired_at.is_(None),
                    (nodes.last_poll_at == require_db_time(NODE_POLL_DRAINED_AT)
                     if observed.get('lastPollAt') == NODE_POLL_DRAINED_AT
                     else nodes.last_poll_at.is_distinct_from(require_db_time(NODE_POLL_DRAINED_AT))),
                    (seen_due | poll_due) if polled else seen_due,
                ).values(**values).returning(*self._observation_columns(for_poll=for_poll))
            ).mappings().first()
        # No row can mean a newer replica observation OR changed control state.
        # Never infer authorization failure or success from rowcount alone.
        return (observation_from_row(row, for_poll=for_poll) if row
                else self.get_node_observation(observed['id'], for_poll=for_poll))
