"""Project command and skill delivery into the Thread event log."""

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
        self._append_delivery_notice(session_id, event)

    def _record_skill_delivery(
        self, command: dict[str, Any], daemon_skips: Any, delivered_ids: list[str] | None = None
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
        # Trust only identifiers from the issued bundle. Older daemons report
        # skips alone, so absence of a skip never implies successful delivery.
        confirmed = set(delivered_ids or ()) - {item["skillId"] for item in skipped}
        delivered = [
            {
                "skillId": skill["skillId"],
                "slug": skill["slug"],
                "revisionId": skill["revisionId"],
                "assignmentMode": skill.get("assignmentMode", "optional"),
            }
            for skill in (command.get("skills") or {}).get("skills", [])
            if skill["skillId"] in confirmed
        ]
        if delivered or skipped:
            event = relay_event("agent.skills", command["sessionId"], {
                "runId": command["runId"],
                "agent": command["agent"],
                "skillsDelivered": delivered,
                "skillsSkipped": skipped,
            })
            event["id"] = f"skills_{command['runId']}"
            self._append_delivery_notice(command["sessionId"], event)
        if not skipped:
            return
        event_id = f"skills_skipped_{command['runId']}"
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
        self._append_delivery_notice(command["sessionId"], notice)

    def _append_delivery_notice(self, session_id: str, event: dict[str, Any]) -> None:
        with self.store.mutation_scope(session_id):
            if self.store.session_event(session_id, event["id"], event["type"]) is None:
                self.store.append_event(session_id, event, hydrate_events=False)
