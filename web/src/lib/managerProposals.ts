import type { ManagerProposal } from "../domain-types/project-manager.js";
import type { DerivedMessage } from "./projectMessages.js";

export interface PlacedThreadProposals {
  /** Proposals anchored to a specific transcript message id. */
  byMessageId: Map<string, ManagerProposal[]>;
  /** Proposals with no visible anchor turn in the transcript (e.g. empty
   *  transcript, or a still-pending proposal whose run hasn't emitted yet). */
  trailing: ManagerProposal[];
}

export interface PlaceThreadProposalsOptions {
  /** All run ids known on the session header (including runs whose events are
   *  in unloaded earlier pages). */
  knownRunIds?: ReadonlySet<string>;
  /** True when older transcript events exist above the currently loaded page. */
  hasEarlierMessages?: boolean;
}

/** Place each proposal next to the turn that produced it instead of pinning
 *  all proposals at the bottom of the thread. */
export function placeThreadProposals(
  proposals: readonly ManagerProposal[],
  messages: readonly DerivedMessage[],
  options: PlaceThreadProposalsOptions = {},
): PlacedThreadProposals {
  const byMessageId = new Map<string, ManagerProposal[]>();
  const trailing: ManagerProposal[] = [];
  if (proposals.length === 0) return { byMessageId, trailing };

  // Iterating in transcript order maps each runId to its final block (the
  // non-continued tail when a live message split the run).
  const anchorByRunId = new Map<string, string>();
  const userMessageIds = new Set<string>();
  for (const msg of messages) {
    if (msg.kind === "agent") {
      anchorByRunId.set(msg.runId, msg.id);
    } else if (msg.kind === "user") {
      userMessageIds.add(msg.id);
    }
  }

  const firstMessageTimestamp = messages[0]?.timestamp;
  const { knownRunIds, hasEarlierMessages = false } = options;

  // Backend returns proposals newest-first; reverse before stable-sorting by
  // createdAt so ties also read chronologically top-to-bottom.
  const ordered = [...proposals].reverse().sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  for (const proposal of ordered) {
    const runAnchor = proposal.runId ? anchorByRunId.get(proposal.runId) : undefined;
    if (runAnchor) {
      const bucket = byMessageId.get(runAnchor);
      if (bucket) bucket.push(proposal);
      else byMessageId.set(runAnchor, [proposal]);
      continue;
    }

    if (proposal.sourceMessageId && userMessageIds.has(proposal.sourceMessageId)) {
      const bucket = byMessageId.get(proposal.sourceMessageId);
      if (bucket) bucket.push(proposal);
      else byMessageId.set(proposal.sourceMessageId, [proposal]);
      continue;
    }

    const isUnloadedEarlierTurn =
      hasEarlierMessages
      && proposal.state !== "pending"
      && (
        (proposal.runId != null && Boolean(knownRunIds?.has(proposal.runId)))
        || (firstMessageTimestamp != null && proposal.createdAt < firstMessageTimestamp)
      );
    if (isUnloadedEarlierTurn) continue;

    trailing.push(proposal);
  }

  return { byMessageId, trailing };
}
