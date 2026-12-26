"use client";

import { useTranslation } from "react-i18next";
import { MentionTag, stripLeadingMention, TransferHeading } from "./TransferHeading";
import type { deriveHandoffStatus } from "../lib/handoffStatus";

export function HandoffStatus({ handoff, image, sourceName, sourceImage }: {
  image?: string;
  sourceName?: string;
  sourceImage?: string;
  handoff: ReturnType<typeof deriveHandoffStatus>;
}) {
  const { t } = useTranslation();
  if (!handoff) return null;
  const note = handoff.note ? stripLeadingMention(handoff.note, handoff.target) : "";
  const hasDetails = Boolean(note || handoff.reason);
  const statusLabel = t(`handoff.status_${handoff.status}`, { agent: handoff.target });
  return (
    <div className="transcript-handoff" data-status={handoff.status} role="status" aria-live="polite">
      <TransferHeading
        live={handoff.status === "running"}
        image={sourceName ? sourceImage : image}
        label={sourceName || handoff.target}
        status={hasDetails ? statusLabel : undefined}
      />
      <div className="transcript-handoff-body">
        {note ? <p><MentionTag name={handoff.target} /> {note}</p> : null}
        {handoff.reason ? <p className="handoff-reason">{handoff.reason}</p> : null}
        {!hasDetails ? <p className="handoff-status-text">{statusLabel}</p> : null}
      </div>
    </div>
  );
}
