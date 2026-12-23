# Automations and routine scheduling

| Concern | Start here | Check alongside it |
| --- | --- | --- |
| Automation discovery and delivery | `backend/relay/automations/service.py`, `matcher.py`; `persistence/automation/discovery.py`, `store.py` | migrations `20261106_0118`/`0119`, bounds/migration/matcher tests; `docs/guides/automations.md` |
| Routine scheduling | `backend/relay/tasks/scheduler.py` | task store claim queries and scheduler tests |

- **Automations are routines on the wire.** The product says Automations (`/automations`, every label), but tasks, events, columns, and API fields keep `routine*` names, like `daemon-node`. `routineTrigger` (schedule, task_event, run_event, webhook, manual) says what fires one; event and webhook firings flow through the transactional `automation_outbox` and `relay/automations/matcher.py`, never through a second dispatch path. v2 fields are `routineTriggers` (0..5, OR-ed), `routineState`, and `routineNextRunAt`; `backend/relay/automations/` is the one seam (`model`, `schedule`, `clock`, `matcher`, `firing`, `service`). Every trigger fires through `automation_state` pending, and the clock — never the reducer — computes next runs, because only it may resolve the server timezone. Legacy `routineCadence`/`routineEnabled`/… events still replay through `upgrade_legacy`; the API rejects them on write.

- `backend/relay/automations/` — automation triggers, schedule, clock,
  matcher, and firing (see the Automations invariant). Discovery is bounded by
  the configured outbox batch: `persistence/automation/discovery.py` reads
  routing projections and persists the round-robin candidate cursor. Broadcast
  routing progress commits with deliveries; it must never be advanced alone.

Check [Task dispatch](tasks.md) for scheduler settings and [Project rules](projects.md) for assignment.
