"""One durable outbox entry per report, with independent Channel receipts."""
from sqlalchemy import Column, Float, Index, Integer, Table, Text

from ..sql import json_type, metadata

reports = Table(
    "automation_reports", metadata,
    Column("id", Text, primary_key=True),
    Column("owner", Text, nullable=False),
    Column("project", Text, nullable=False),
    Column("bot", Text, nullable=False),
    Column("routine", Text, nullable=False),
    Column("occurrence", Text, nullable=False),
    Column("kind", Text, nullable=False),
    Column("created", Float, nullable=False),
    Column("due", Float),
    Column("lease", Text),
    Column("state", Text, nullable=False),
    Column("thread", Text),
    Column("body", Text),
    Column("details", json_type(), nullable=False),
    Index("ix_report_due", "due"),
    Index("ix_report_history", "routine", "created"),
    Index("ix_report_occurrence", "occurrence", "created"),
    Index("ix_report_thread", "bot", "created"),
)

deliveries = Table(
    "automation_report_deliveries", metadata,
    Column("report", Text, primary_key=True),
    Column("provider", Text, primary_key=True),
    Column("integration", Text, nullable=False),
    Column("destination", json_type(), nullable=False),
    Column("state", Text, nullable=False),
    Column("attempt", Integer, nullable=False),
    Column("due", Float),
    Column("message", Text),
    Column("thread", Text),
    Index("ix_report_reply", "integration", "message"),
)

incidents = Table(
    "automation_report_incidents", metadata,
    Column("routine", Text, primary_key=True),
    Column("key", Text, primary_key=True),
    Column("severity", Text, nullable=False),
    Column("notified", Float, nullable=False),
)

# A single coalescing inbox slot per supervised Task. Task events retain history.
supervision = Table(
    "task_supervision", metadata,
    Column("task", Text, primary_key=True),
    Column("project", Text, nullable=False),
    Column("owner", Text, nullable=False),
    Column("bot", Text, nullable=False),
    Column("subscription", Text, nullable=False),
    Column("sequence", Integer, nullable=False),
    Column("revision", Integer, nullable=False),
    Column("phase", Text, nullable=False),
    Column("due", Float),
    Column("question", Text),
    Column("advice", Text),
    Index("ix_task_supervision_due", "due"),
    Index("ix_task_supervision_project", "project"),
)
