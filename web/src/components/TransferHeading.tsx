import type { ReactNode } from "react";
import { IdentityMark } from "./IdentityMark";
import { ProfileImage } from "./ProfileImagePicker";

export function TransferHeading({ image, label, status }: {
  image?: string;
  label: ReactNode;
  status?: string;
}) {
  return (
    <span className="transfer-heading">
      <span className="rail-node rail-node-agent" aria-hidden="true">
        <ProfileImage src={image} alt="" fallback={<IdentityMark kind="agent" />} />
      </span>
      <span>{label}</span>
      {status ? <span className="msg-speaker-slot">{status}</span> : null}
    </span>
  );
}
