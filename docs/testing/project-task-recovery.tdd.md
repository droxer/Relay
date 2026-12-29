# Project Bot Task recovery test evidence

## RED

Checkpoint `815f6c58f` reproduced six failing backend cases covering the
setting, guidance and isolated retries. The private bot setup tests at
390 and 1440 pixels both failed because the drawer lacked the control.

## GREEN

The focused backend run passed 102 tests. It covered Task recovery, reporting,
supervision, Workflow execution, required checks, layering and module size.
Coverage measured 155 of 166 statements (93%) across the new recovery worker
and its persistence queries. The two browser cases passed after rebuilding
the web export. They verify the default mode, saving an autonomous setting,
reopening the drawer and deleting the bot.

The recovery tests also exercise owner edits and cancellation, stale leases,
duplicate processing, concurrent failures, private update preferences, approval
gates, permission modes, changed grants, preserved sibling results and replay
of the Workflow log.

## Follow-up checks

At checkpoint `04d57d0bb` the initial tests passed. Two further scenarios
exposed missing exit information and an extra automatic retry after the
owner manually retried one of two blocked steps. The final worker checks
the current round and assignment before showing an exit code and defers
to the owner after a manual retry or rework. The tests also cover exhausted
verification, check errors and an unconfirmed runtime input.

After reusing Workflow diagnostics and simplifying the settings request,
143 backend tests passed with 172 of 180 statements covered (96%) across
the two recovery modules. All 11 Project Bot browser tests passed.

## Review fixes

At checkpoint `f7e72f5d3`, ten cases failed and the cancellation control
passed. These reproduced automatic retries after a permission change, a
preflight rejection and legacy scheduler cleanup, duplicate guidance on
replayed claims, suppressed notices and unwanted advice in Notify only.
Additional cases cover both legacy retry codes, queued dispatch failures
and the supervision summary.

The focused run passed all 195 tests, including scheduler cases. Coverage
reached 183 of 190 statements (96%) across the recovery worker and its
persistence queries. The browser tests verified the Full access hint at
390 and 1440 pixels.

## Reproduce

From the repository root, run the following in Bash.

```bash
uv run --project backend --extra dev --with coverage coverage run --data-file=/tmp/relay-bot-cov -m pytest -n0 -q \
  backend/tests/api/test_{project_task_recovery,automation_reporting,task_supervision,task_workflows,task_verification,parallel_workflows,workflow_progression}.py \
  backend/tests/unit/test_{layering,module_size,task_scheduler}.py
uv run --project backend --extra dev --with coverage coverage report --data-file=/tmp/relay-bot-cov -m \
  --include='*/task_recovery.py,*/reporting/recovery.py'
npm run test:e2e -w web -- projectManager.spec.ts
```
