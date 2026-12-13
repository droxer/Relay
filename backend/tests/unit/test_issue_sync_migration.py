"""Legacy links retain immutable provenance, including on event replay."""

import importlib.util
import json
from pathlib import Path

from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, text


def test_migrate_issue_sync():
    path = Path(__file__).parents[2] / "migrations/versions/20261213_0147_issue_sync_recovery.py"
    spec = importlib.util.spec_from_file_location("issue_sync_recovery", path)
    assert spec and spec.loader
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    with create_engine("sqlite://").begin() as conn:
        migration.op = Operations(MigrationContext.configure(conn))
        conn.exec_driver_sql("CREATE TABLE tasks (id TEXT PRIMARY KEY, external_ref TEXT, snapshot JSON)")
        conn.exec_driver_sql("CREATE TABLE task_events (task_id TEXT, type TEXT, payload JSON)")
        conn.exec_driver_sql("CREATE TABLE project_github_syncs (project_id TEXT, repository_id INTEGER, "
                             "page INTEGER, scan_started TEXT, lease TEXT, due FLOAT)")
        conn.exec_driver_sql("CREATE TABLE project_github_issue_links (project_id TEXT, task_id TEXT, "
                             "number INTEGER, closed BOOLEAN)")
        conn.exec_driver_sql("INSERT INTO project_github_syncs VALUES ('p', 77, 6, 'time', 'lease', 123)")
        conn.exec_driver_sql("INSERT INTO project_github_issue_links VALUES ('p', 'a', 1, 0)")
        old = json.dumps({"title": "Original", "externalSource": {"ref": "github:octo/hello#1"}})
        for key in ("a", "b"):
            conn.exec_driver_sql("INSERT INTO tasks VALUES (?, 'github:octo/hello#1', ?)", (key, old))
            conn.exec_driver_sql("INSERT INTO task_events VALUES (?, 'task.created', ?)", (key, old))
        migration.upgrade()
        assert conn.scalar(text("SELECT page FROM project_github_syncs")) == 1
        snapshot = conn.scalar(text("SELECT snapshot FROM tasks WHERE id='a'"))
        assert json.loads(snapshot) == {"title": "Original", "externalSource": {"ref": "github:id:77#1", "synced": True}}
        assert conn.scalar(text("SELECT payload FROM task_events WHERE task_id='a'")) == snapshot
        assert conn.scalar(text("SELECT snapshot FROM tasks WHERE id='b'")) == old
        migration.downgrade()
        assert conn.scalar(text("SELECT closed FROM project_github_issue_links")) == 1
