# ADR-045 Goal mode in Standalone Threads

Proposed. Extends [ADR-016](016-collaboration-conductor.md) and narrows
[ADR-034](034-optional-completion-reports.md) for explicit Goal requests.

A person can authorize bounded work against completion criteria. The sender
chooses this mode explicitly. A Project goal, a suggestion, a normal message
and a Task acceptance policy retain their existing meanings.

The Collaboration Conductor freezes the criteria, deadline, original roster
and continuation owner at admission. For Relay execution, the final reporter
evaluates all criteria after ordinary consultations and repairs. Reuse a single
Run Request and its execution reservation. A second scheduler could race with
the Thread queue or spend the budget twice. Each revision gets a deterministic
child round and new assignments. The round event precedes the cursor update.
Dispatch checks both the cursor and round identity. Duplicate terminal events
cannot authorize another iteration.

ADR-034 allows silence on ordinary successful turns. Goal mode adds an
explicit decision about spending another round. Require attributed evidence
from required contributions and a run-bound aggregate verdict. Missing
confirmation stops for human inspection. Retrying a silent step could repeat
an external action. Repeated gaps with identical evidence and the round limit
also stop continuation. The verdict records an Agent claim. Independent Task
verification and acceptance remain separate.

One composer command requests a Goal. The Conductor selects a native
adapter for one supported text-only assignment outside a Team with no
explicit round limit. Antigravity, OpenCode and Grok Build negotiate command
support in the chosen ACP session before the first prompt. If unavailable,
the adapter sends ordinary work once and retains the Relay round budget. A late capability
update cannot change the selected path.

Each native Goal owns a private runtime session and deadline. Codex confirms
the matching objective through app-server. OpenCode and Grok Build bind
the native goal ID and objective to the selected session. Both require the
runtime's completion event even if the prompt has already returned.
Claude Code and Antigravity
require both a successful command path and a run-bound evidence report.
Never retry completed or uncertain native work through a second loop.
Keep the private runtime session out of ordinary resume paths and preserve
cancellation and lease recovery.

Upgrade backend readers and capable daemons before enabling the composer
command. Drain active Goal requests before a rollback. Existing manifests
need no migration. See the [API contract](../api.md#goal-mode) and
[registry tests](../../backend/tests/api/test_goal_mode.py).
