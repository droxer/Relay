"""Project command delivery and unavailable skills into the Thread event log."""

from __future__ import annotations

from typing import Any

from ...persistence.events import relay_event
from ..state import RegistryState


class RunDeliveryEventMixin(RegistryState):
    def _record_handoff_delivery(self, command: dict[str, Any], status: str) -> None:
        if not command.get("reportExecutionStarted"):
            return
        delivery = command.get("delivery") or {}
        if not delivery.get("roundId"):
            return
        session_id = command["sessionId"]
        event_id = f"delivery_{command['runId']}_{status}"
        session = self.store.get_session(session_id)
        if any(event.get("id") == event_id for event in session.get("events", [])):
            return
        event = relay_event(
            "collaboration.delivery",
            session_id,
            {
                "roundId": delivery["roundId"],
                "assignmentId": command["assignmentId"],
                "runId": command["runId"],
                "status": status,
            },
        )
        event["id"] = event_id
        self.store.append_event(session_id, event, hydrate_events=False)

    def _record_skipped_skills(
        self, command: dict[str, Any], daemon_skips: Any
    ) -> None:
        allowed = {
            (skill.get("skillId"), skill.get("slug"))
            for skill in (command.get("skills") or {}).get("skills", [])
            if isinstance(skill, dict)
        }
        accepted: dict[tuple[Any, Any], dict[str, Any]] = {}
        slugs_by_id = dict(allowed)
        for item in daemon_skips if isinstance(daemon_skips, list) else []:
            if not isinstance(item, dict):
                continue
            key = (item.get("skillId"), item.get("slug", slugs_by_id.get(item.get("skillId"))))
            if key not in allowed:
                continue
            accepted.setdefault(key,
                {"skillId": key[0], "slug": key[1], "reason": item.get("reason")}
            )
        combined = [*(command.get("_skillsSkipped") or []), *accepted.values()]
        unique = {
            (item.get("skillId"), item.get("slug"), item.get("reason")): item
            for item in combined
            if isinstance(item, dict)
        }
        skipped = sorted(
            unique.values(),
            key=lambda item: (
                item.get("slug") or "",
                item.get("skillId") or "",
                item.get("reason") or "",
            ),
        )
        if not skipped:
            return
        event_id = f"skills_skipped_{command['runId']}"
        session = self.store.get_session(command["sessionId"])
        if any(event.get("id") == event_id for event in session.get("events", [])):
            return
        names = ", ".join(
            f"{item.get('slug') or item['skillId']} ({item['reason']})"
            for item in skipped
        )
        notice = relay_event(
            "system.notice",
            command["sessionId"],
            {
                "runId": command["runId"],
                "agent": command["agent"],
                "text": f"Some granted skills were unavailable: {names}.",
                "reason": "skills-skipped",
                "skillsSkipped": skipped,
            },
        )
        notice["id"] = event_id
        self.store.append_event(command["sessionId"], notice, hydrate_events=False)
