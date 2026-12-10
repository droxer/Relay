"""SQLAlchemy metadata and column helpers shared by every table definition.

Kept free of store logic so `relay.persistence.tables` can declare the whole
schema without importing any store, and stores can import the tables without a
cycle.
"""

from __future__ import annotations

import json
from typing import Any
from uuid import UUID

from sqlalchemy import JSON, Column, MetaData, Text, Uuid, column, func, literal
from sqlalchemy.dialects.postgresql import JSONB, array

from ..core.ids import new_database_id

# Every database-backed store registers its tables here. One MetaData is what
# lets foreign keys cross aggregate boundaries (agents -> users, placements
# -> daemon_nodes) and lets `tests/unit/test_schema_drift.py` compare the
# migrated schema against the declared one.
#
# Snapshot convention: stores that keep a `snapshot` JSON column treat it as the
# authoritative record. Sibling columns (display_name, executor_kind, status, …)
# are derived projections used only for filtering, ordering, and uniqueness;
# they are rewritten from the snapshot on every write. A migration that edits a
# snapshot must update the derived columns in the same statement.
metadata = MetaData()


def entity_uuid_type() -> Any:
    """Native UUID in PostgreSQL, with TEXT retained for SQLite test stores."""
    return Uuid(as_uuid=False).with_variant(Text(), "sqlite")


def names_no_uuid_row(engine: Any, value: Any) -> bool:
    """Whether ``value`` cannot match any row of a ``uuid`` key column here.

    PostgreSQL rejects a non-UUID bound to a native ``uuid`` column with a
    DataError (a 500 at the API) where SQLite, which stores these keys as
    text, just finds no row. A lookup by an id from a URL, a daemon, or a
    request body checks this first so both dialects answer "not found".
    SQLite is unaffected: there any string can be a key.
    """
    if engine.dialect.name == "sqlite":
        return False
    try:
        UUID(str(value))
    except (TypeError, ValueError):
        return True
    return False


def json_type() -> Any:
    """JSONB in PostgreSQL, plain JSON for SQLite test stores.

    Migrations have always created `jsonb`; declaring bare `JSON` here made
    `create_all` produce `json` columns instead, which sort and index
    differently.
    """
    return JSON().with_variant(JSONB(), "postgresql")


def set_json_field(dialect: str, column: Any, key: str, value: str | bool) -> Any:
    """Set one object key in place without transferring the document."""
    if dialect == "postgresql":
        return func.jsonb_set(column, array([key]), literal(value, type_=JSONB))
    return func.json_set(column, f'$.{json.dumps(key)}', func.json(json.dumps(value)))


def jsonb_fields(document: Any, *keys: str) -> Any:
    """Project several PostgreSQL JSONB fields with one read of the document."""
    return func.jsonb_to_record(document).table_valued(
        *(column(key, JSONB) for key in keys),
    ).render_derived(with_types=True).lateral()


def database_id_column() -> Column[Any]:
    return Column("id", entity_uuid_type(), primary_key=True, default=new_database_id)
