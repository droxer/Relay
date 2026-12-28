# ADR-029 Project Bot discussion messages

## Status

Accepted for Project Bot discussions.

## Context

An Agent can answer an opening question and then miss a follow-up. The
participant list alone cannot tell the Project Bot which question still
needs an answer. Repeated turns share an assignment, and retries can acquire
new commands.

## Decision

Use the [conductor's existing delivery path](016-collaboration-conductor.md).
Keep a single list of message references in the run request's discussion
history. The inbox filters by recipient and the outbox filters by sender.
Both use Logical Agent IDs within one admitted Project, Thread and round.

The opening creates one question per invited peer. Only a follow-up accepted
by the turn policy creates another question. A response identifies the
exact question through `inReplyTo`. The round ID, transcript position and
recipient form a stable message ID. Run IDs link to transcript evidence.
The message list contains no copies of the text.

The registry saves receipts and new messages with the same guarded update
that advances the turn. A pending message is delivered when its recipient's
linked command has a recorded dispatch. A usable turn acknowledges its
inbox. An acknowledgement records receipt, without judging the answer.
A failed or skipped turn marks its inputs failed. Stop and queued owner
messages cancel outstanding deliveries. A pause preserves them.

At normal close, dispatch failure or cancellation, the Thread event carries the settled
`agentMessages` alongside `discussionEnd`. Summary retries read only the
source round's archive and mark missing follow-ups beside their questions.
Older discussions without an archive retain transcript-based summaries.

## Consequences

No schema migration, new broker or daemon capability is required. The registry
reserves a prepared parent and runs up to five opening questions together
on one Computer, bounded by its capacity. It joins replies in roster order
using the assignment IDs, so recovery can resume a partial group. A peer
still running after five minutes receives a cancellation request and keeps
its reservation until it exits. Single-slot Computers, mixed placements
and follow-ups use sequential turns. Live roster and owner controls apply
to both paths. Drain older dispatch workers before enabling parallel rounds
because older workers interpret the parallel marker as a boolean. A message grants no execution authority. The mailbox is
internal to a discussion and cannot deliver work into another Thread.
