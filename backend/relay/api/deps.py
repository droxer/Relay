from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import date
from typing import Annotated, Any

from fastapi import Depends, Request

from ..persistence.chat.store import DatabaseChatIntegrationStore
from ..daemon_registry.registry import DaemonNodeRegistry
from ..daemon_registry.node_backend import ServerDaemonNodeBackend
from ..persistence.protocols import (
    AgentPlacementStore,
    AgentStore,
    AuthStore,
    DaemonStore,
    OrgSettingsStore,
    ProjectStore,
    TeamStore,
)
from ..persistence.session.protocol import SessionStore
from ..persistence.task.protocol import TaskStore
from ..persistence.account.profile_images import DatabaseProfileImageStore
from ..persistence.skill.store import DatabaseSkillStore
from ..computer.load import ComputerLoads
from ..realtime.event_notifier import KeyedEventNotifier, PostgresNotificationBridge
from ..persistence.daemon.managed_nodes import DatabaseManagedNodeStore
from ..persistence.automation.store import DatabaseAutomationStore
from ..persistence.workflow.store import DatabaseWorkflowStore
from ..persistence.notification.store import DatabaseNotificationStore
from ..core.settings import AppSettings
from ..security.rate_limit import AuthRateLimiter
from ..execution.lifecycle import ExecutionLifecycleService
from ..accounts.password_reset import PasswordResetService
from ..accounts.waitlist import WaitlistService
from ..accounts.github_connection import GitHubConnectionService
from ..connections.service import ConnectionService
from .computers.preview_content import PreviewContent

ChatProbe = Callable[[dict[str, Any]], Awaitable[tuple[bool, str]]]
ChatProvision = Callable[[dict[str, Any], str], Awaitable[tuple[bool, str]]]


@dataclass(frozen=True)
class AppContext:
    session_store: SessionStore
    task_store: TaskStore
    daemon_store: DaemonStore
    # Concrete: routes use the integration admin surface, which the read-only
    # ``ChatStore`` protocol does not declare; this is the database implementation.
    chat_store: DatabaseChatIntegrationStore
    registry: DaemonNodeRegistry
    backend: ServerDaemonNodeBackend
    auth_store: AuthStore
    managed_node_store: DatabaseManagedNodeStore
    agent_store: AgentStore
    team_store: TeamStore
    project_store: ProjectStore
    skill_store: DatabaseSkillStore
    agent_placement_store: AgentPlacementStore
    # Concrete, as the app builds it: ``ProfileImageStore`` in the protocols
    # module disagrees with the store's real save/read signatures.
    profile_image_store: DatabaseProfileImageStore
    org_settings_store: OrgSettingsStore
    control_plane_notifier: KeyedEventNotifier
    today: Callable[[], date]
    settings: AppSettings
    automation_store: DatabaseAutomationStore
    notification_store: DatabaseNotificationStore
    execution_lifecycle: ExecutionLifecycleService
    # None when the database has no LISTEN/NOTIFY bridge (SQLite).
    computer_loads: ComputerLoads
    notification_bridge: PostgresNotificationBridge | None
    # Always built: admins invite by email on every install. RELAY_WAITLIST_ENABLED
    # gates only the public join route.
    waitlist: WaitlistService
    password_reset: PasswordResetService
    auth_rate_limiter: AuthRateLimiter
    automation_webhook_limiter: AuthRateLimiter
    automation_webhook_failure_limiter: AuthRateLimiter
    waitlist_rate_limiter: AuthRateLimiter
    password_reset_rate_limiter: AuthRateLimiter
    thread_image_rate_limiter: AuthRateLimiter
    chat_probe: ChatProbe
    chat_provision: ChatProvision
    github_connection: GitHubConnectionService | None = None
    connections: ConnectionService | None = None
    decision_email_available: bool = False
    preview_content: PreviewContent = field(default_factory=PreviewContent, repr=False)


    @property
    def workflow_store(self) -> DatabaseWorkflowStore:
        # Shared database, independent aggregate; the Team store retains the
        # construction seam for legacy integrations and test fixtures.
        return self.team_store.workflow_store


def app_context(request: Request) -> AppContext:
    """The context ``create_app`` built once at startup (``app.state.context``).

    Every API module reaches application state through this, never through
    ``request.app.state`` directly (``tests/unit/test_api_state_access.py``).
    """
    context: AppContext = request.app.state.context
    return context


AppContextDep = Annotated[AppContext, Depends(app_context)]
