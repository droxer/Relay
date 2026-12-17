import { useState } from "react";
import type { TFunction } from "i18next";
import type { RelaySession } from "../types";
import { ProjectMessagesAccumulator, type TranscriptPrefix } from "../lib/projectMessages";

/** Render-local projections retain suffix processing without mutating committed state. */
export function useProjectedMessages(session: RelaySession | undefined, t: TFunction, prefix?: TranscriptPrefix) {
  const [projection, setProjection] = useState(() => ({
    session,
    t,
    prefix,
    ...new ProjectMessagesAccumulator().advance(session, t, prefix),
  }));
  if (projection.session !== session || projection.t !== t || projection.prefix !== prefix) {
    const next = { session, t, prefix, ...projection.accumulator.advance(session, t, prefix) };
    setProjection(next);
    return next.messages;
  }
  return projection.messages;
}
