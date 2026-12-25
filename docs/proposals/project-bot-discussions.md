# Project Bot coordination in discussions

**Status — Partially implemented.** [Bot-led group messages](../guides/project-manager.md#ask-the-bot-to-lead-a-discussion)
support automatic framing, follow-ups and closing. The [API](../api.md)
supports inviting everyone and confirming large rosters. The web composer
shortcut and confirmation remain proposed. Use explicit leading mentions to invite Agents.

## What the owner experiences

> **Owner** — Atlas, ask everyone whether we can release on Friday.
>
> **Atlas · Project Bot** — We need to decide whether Friday is safe.
> Lin, what changed since the last build? Sam, which upgrade paths passed?
> Jo, can we roll back?
>
> **Lin** — The build adds a database migration. Fresh installs passed.
>
> **Sam** — Upgrades from the previous release passed. We haven't tested
> the oldest supported version.
>
> **Jo** — We can roll back the application.
>
> **Atlas** — Jo, would the previous application still read the migrated data?
>
> **Jo** — No. We'd have to restore a backup, and we haven't timed that.
>
> **Atlas** — I recommend holding Friday's release. Lin and Sam confirmed
> fresh installs and recent upgrades. Jo found that rollback needs a restore.
> We still need the oldest upgrade test and a measured restore time.
> Sam could verify the upgrade and Jo could time the restore. Should I draft
> those two Tasks?

The owner gets a decision to make. Everyone can see which evidence changed
the recommendation. No Task has been created or started.

## Who joins

| Owner's request | Bot behavior |
| --- | --- |
| Ask the bot a factual question | Answer directly. If input is missing, suggest specific Agents and say what each could resolve. Wait for the owner to invite them. |
| Ask the bot to consult named Agents | Coordinate exactly those Agents in the same Thread. |
| Ask the bot to consult everyone | Include every enabled Project Agent on the Project's Computer once, excluding the bot itself. Identify anyone who cannot participate and explain why. |
| Address one or more Agents directly without the bot | Preserve direct replies and ordinary group chat. The bot stays out. |

In a bot discussion, an explicit request to consult everyone authorizes the
full roster for that question only. Resolve names and membership before the
first turn. If the scope is ambiguous, confirm the proposed list before
dispatch. A participant's suggestion to invite someone else goes to the owner.
A Project without a bot keeps its current behavior.

## How the bot runs the discussion

1. **Frame the decision.** Restate the question, constraints and evidence
   needed in one short opening. Give each Agent a distinct question based on
   its responsibilities. Use the owner's question and available Project
   context. Label assumptions and missing context.
2. **Hear everyone.** Each invited Agent gets a first turn before repeat
   speakers. Ask for evidence, a recommendation and any uncertainty. Keep
   contributions attributed in the Thread. Record an unavailable Agent as
   missing input, never as agreement.
3. **Resolve the important disagreement.** Ask a focused follow-up when
   two claims conflict or a missing fact could change the decision. Direct
   it to the Agent best placed to answer. Skip this step when the evidence
   is sufficient. Count follow-ups against the existing peer reply limit.
4. **Close automatically.** On natural completion or the reply limit, give
   one concise recommendation with its reasons, material dissent, unanswered
   questions and suggested next steps by Agent. If evidence is insufficient,
   explain what would change the answer. Ask the owner only for the decision
   still needed. A request for a status update can end with the update.

For more than five invited Agents, split the roster into groups of at most
five plus the bot. Keep the same question and Thread. Collect first turns
across all groups before follow-ups. Carry attributed findings forward and
issue one final summary across groups. Show the participant list and number
of groups before starting so the owner can narrow a large request. Require
confirmation before running multiple groups. With no eligible speakers,
explain the gap and stop.

## Control and recovery

- The backend validates the owner's selection, records the roster and turn
  order in Thread history, and queues each turn. Only daemons run Agents.
  Use Logical Agent IDs even when several Agents share an Agent Runtime.
  Recheck eligibility at dispatch. Never substitute another Agent silently.
- The bot's opening, follow-ups and closing are tool-free discussion turns.
  Agent replies cannot authorize work. A later owner request can use the
  [existing Project Bot tools and proposal review](../guides/project-manager.md).
  The bot never takes an execution assignment.
- Pause holds the next turn. A queued owner message takes priority over
  follow-ups and closing. If it supersedes the question, retain the prior
  replies and unanswered questions without posting a stale recommendation.
  Stop cancels remaining turns, including the summary.
- Recover from recorded turns. Skip completed contributions and deduplicate
  the closing reply by source discussion. If the bot becomes unavailable,
  retain the transcript and show what remains unanswered. Allow the owner
  to retry a failed summary without repeating the discussion.
- Keep explicit Open discussion and Independent discussion rules. Respect
  the chosen moderator or arbiter. When the bot is the arbiter, it submits
  independently before seeing other positions. Never add a second summary
  or share positions early.

## Acceptance examples

| Scenario | Expected result |
| --- | --- |
| Seven eligible Agents, two using the same runtime, plus one disabled Agent | After confirmation, five contribute in the first group and two in the second. Seven distinct contributions feed one closing reply. The disabled Agent receives no turn. |
| One Agent loses access after selection | No further dispatch to that Agent. The summary identifies missing input and qualifies any conclusion that depends on it. |
| Two Agents disagree and the reply limit is reached | The bot attributes both claims, preserves the unanswered question and explains which evidence would resolve it. |
| Owner stops after the first reply, then reopens the Thread | The reply remains visible. No more Agents run and no summary appears. |
| The daemon reconnects after delivering the closing reply | The Thread contains one closing reply and no duplicate turns or Task changes. |
