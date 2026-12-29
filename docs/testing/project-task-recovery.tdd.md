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

## Reproduce

From the repository root, run the following in Bash.

```bash
uv run --project backend --extra dev --with coverage coverage run --data-file=/tmp/relay-bot-cov -m pytest -n0 -q \
  backend/tests/api/test_{project_task_recovery,automation_reporting,task_supervision,task_workflows,task_verification,parallel_workflows}.py \
  backend/tests/unit/test_{layering,module_size}.py
uv run --project backend --extra dev --with coverage coverage report --data-file=/tmp/relay-bot-cov -m \
  --include='*/task_recovery.py,*/reporting/recovery.py'
npm run test:e2e -w web -- projectManager.spec.ts -g 'optional private bot'
```
