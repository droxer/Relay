# ADR-034 — Optional Agent completion reports

## Status

Accepted. Revises the report requirements in ADR-014, ADR-019, ADR-020 and
ADR-021. Keeps ADR-023 approval gates and ADR-033 retry limits.

## Context

A successful Agent can deliver a file and omit a separate completion report.
Repeating that assignment can duplicate an external action. A second omission
previously required a human reply, even for an Automation with no decision to make.

## Alternatives and trade-offs

- [Raft](https://docs.raft.build/hand-off-your-first-task/) describes an Agent
  posting the result and marking the Task done. The requester can ask for a
  handoff before completion. This fits routine, reversible work.
- [Multica](https://multica.ai/docs/assigning-issues) defaults to review on
  delivery. Its [workflows](https://multica.ai/docs/workflows) rely on explicit
  status changes for handoffs. A run can end after answering a question while
  the underlying issue remains open. This fits work with a designated reviewer.
- [Orca](https://orca.dev/docs/model/agents-sessions) separates finished
  sessions from sessions awaiting permission or input. Its session indicator
  makes no claim about acceptance of a linked issue.

These are public interaction models. They do not establish which internal
files each platform uses. Relay treats a requested news digest as the
deliverable. Requiring another document that says the digest was written adds
no independent check of its contents.

With automatic acceptance a silent successful run can close a Task and release
dependent work even if the Agent overlooked part of the request. Use a named
output for a downstream data dependency, a verification check for an objective
condition, or human review for a judgment call. A progress update in a separate
discussion cannot close the original Task. In an execution turn the Agent must
signal unfinished work explicitly.

## Decision

Only an explicit Task instruction makes a report a deliverable. Use the
requested format and destination. To enforce delivery automatically, configure
a named Workflow output or a verification check. Relay does not parse keywords
in a Task description. Neither human review nor suggestions require paperwork.

A matching successful terminal event permits completion without an Agent
report. No reminder or Wait follows solely from absent prose, an absent
result file, absent evidence or optional next steps. Reported completion
with evidence remains an Agent claim. Preserve the following distinctions.

- An executed assignment with no report is unverified. A required assignment
  that never executed cannot be credited. Keep findings, genuine questions,
  failure, cancellation, exhaustion of the continuation budget, and invalid
  control input distinct from successful execution.
- A Task follows its configured acceptance policy. An automatic Task can
  reach Done with an unverified Thread. Human acceptance still requires
  Review. A configured verification check still requires its recorded result.
  Never infer a check from an exit code, a suggestion or the text of a reply.
- A Team may proceed without a member's evidence. A coordinator still supplies
  a required plan. Consultations, repair findings, decisions and handoffs
  retain their structured contracts. A valid continuation remains bounded.
- A Workflow still needs each named output, review verdict, requested revision
  feedback, configured check and approval. Free-text criteria remain instructions
  to the Agent. Relay does not infer their satisfaction from natural language.
- Automation occurrences follow Task policy. Delivery of an Automation report
  is a separate user-configured action. Normal Task status transitions still
  release prerequisites and drive notifications and triggers.

## Direct Task decisions

A single Agent executing a Task or Automation occurrence decides when the
requested work meets its acceptance criteria. Its normal final answer ends
the work. It writes no completion file. A requested report is a deliverable
in the requested format. A valid `continue` or `blocked` decision uses the
existing run-bound control channel independently of optional evidence.

A stale result file previously caused a Wait even when the Agent finished
successfully and supplied the deliverable. This revises the handling of
invalid input above for direct Tasks. Discard rejected files, record the
diagnostic in Task activity and apply the same acceptance policy as for
an absent file. Never borrow a decision, evidence or project context from
a different run. A successful turn without usable evidence stays unverified.
Execution errors, truncated output, checks, human review and required Team
or Workflow handoffs remain separate. Suggestions have no effect on status.

## Rollout and history

The server advertises `optional_completion_report` per command and
`task_decision_only` for direct Tasks. Older daemons
may still write reports. A new daemon keeps the previous instructions when
the server omits the flag. New `workflow.step_finished` events carry
`optionalReport`. Without that marker, replay applies the original report
requirements. Upgrade all server readers before relying on the new semantics.
Do not replay new events through a server that predates this ADR.

No migration or bulk status change. For an existing Wait, inspect the Task's
current round, owner, checks, deliverables and outstanding questions. A
historical `check` with `unreported: true` can be closed through the existing
owner action to mark the Task done after confirming the work. For an
Automation, act on the occurrence. If the Thread has since changed scope,
use the Task's own record. A discussion about progress never supplies
execution authority. Existing approval and verification checks still apply.
