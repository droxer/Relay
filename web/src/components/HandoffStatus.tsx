"use client";

import { useTranslation } from "react-i18next";
import { TransferHeading } from "./TransferHeading";
import type { deriveHandoffStatus } from "../lib/handoffStatus";

export function HandoffStatus({ handoff, image }: { image?: string; handoff: ReturnType<typeof deriveHandoffStatus> }) {
  const { t } = useTranslation();
  if (!handoff) return null;
  return (
    <div className="transcript-handoff" data-status={handoff.status} role="status" aria-live="polite">
      <TransferHeading image={image} label={t(`handoff.status_${handoff.status}`, { agent: handoff.target })} />
      {handoff.note ? <p>{handoff.note}</p> : null}
      {handoff.reason ? <p className="handoff-reason">{handoff.reason}</p> : null}
    </div>
  );
}
