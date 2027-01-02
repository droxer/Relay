# ADR-042 AI acceptance for single-Agent Tasks

Accepted. Extends ADR-034 and ADR-039.

The owner can choose AI acceptance and a different Logical Agent for a
single-Agent Task. Automatic completion remains the default. Required files
and verification checks still require human review. Keep existing Workflow,
Team and Automation policies intact.

Persist aiAcceptance on Task creation and update events. Compile two steps
at dispatch using live Project or Computer eligibility and freeze them in
the Workflow Run. This keeps the assignment editable before execution and
reuses the existing reservation, replay, bound results and revision loop.
The reviewer shares the working directory and is instructed to inspect only.
A verdict is an Agent judgment, not independent sandbox enforcement.

Require an explicit pass. Revise with feedback repeats the work within the
saved limit. An inconclusive or invalid review or exhausted limit ends the
round for human review. Preserve execution failures and cancellations.
Test through real registry events, including wrong reviewer, replay,
missing verdict and exhaustion. Upgrade all backend readers before enabling
the UI. No backfill is needed. Drain AI Tasks before reverting the backend.
