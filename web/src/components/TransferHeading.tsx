import "../styles/features/speaker-mark.css";
import type { ReactNode } from "react";
import { IdentityMark } from "./IdentityMark";
import { ProfileImage } from "./ProfileImage";

export function stripLeadingMention(text: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`^@${escaped}(?:\\s+|(?=[,:;!?]))`, "i"), "");
}

export function MentionTag({ name }: { name: string }) {
  return (
    <span className="msg-mention" translate="no">
      <span className="msg-mention-sigil">@</span>
      {name}
    </span>
  );
}

export function TransferHeading({ image, label, status, live }: {
  image?: string;
  label: ReactNode;
  status?: string;
  live?: boolean;
}) {
  return (
    <span className="transfer-heading" data-live={live || undefined}>
      <span className="rail-node rail-node-agent" aria-hidden="true">
        <ProfileImage src={image} alt="" fallback={<IdentityMark kind="agent" />} />
      </span>
      <span className="transfer-name">{label}</span>
      {status ? <span className="msg-speaker-slot meta-text flex-none">{status}</span> : null}
    </span>
  );
}
