import "../../styles/features/mention-actions.css";
import { useTranslation } from "react-i18next";
import { ActionHandoff, ActionRoute, ICON, NavThreads } from "../icons";
import type { MentionAction } from "./Composer";

export function ComposerMentionFooterChip({
  kind,
  requesterName,
}: {
  kind: MentionAction["kind"];
  requesterName: string;
}) {
  const { t } = useTranslation();
  return (
    <span className="mention-footer-chip" data-kind={kind}>
      {kind === "delegate"
        ? t("delegation.return_to", { requester: requesterName })
        : t("delegation.no_return")}
    </span>
  );
}

export default function ComposerMentionActions({
  action,
  canDelegate,
  hasImages,
  requesterId,
  requesterName,
  sendPending,
  sessionId,
  targetId,
  targetName,
  targetRole,
  onSelect,
}: {
  action: MentionAction | null;
  canDelegate: boolean;
  hasImages: boolean;
  requesterId: string;
  requesterName: string;
  sendPending: boolean;
  sessionId: string;
  targetId: string;
  targetName: string;
  targetRole: string | null | false | undefined;
  onSelect: (next: MentionAction | null) => void;
}) {
  const { t } = useTranslation();
  const hasAttachmentWarning = Boolean(action && hasImages);
  const showStatus = Boolean(action) || !canDelegate;
  const statusTone = hasAttachmentWarning ? "warn" : action?.kind ?? "restricted";
  const routeText = hasAttachmentWarning
    ? t("delegation.text_only_short")
    : action?.kind === "delegate"
      ? `${targetName} ⇄ ${requesterName}`
      : action?.kind === "handoff"
        ? `${requesterName} → ${targetName}`
        : t("delegation.no_delegation_short");
  const hintText = action
    ? t(hasImages ? "delegation.text_only" : `delegation.hint_${action.kind}`, {
        requester: requesterName,
        target: targetRole ? `${targetName} (${targetRole})` : targetName,
      })
    : t("delegation.target_restricted", { requester: requesterName, target: targetName });

  return (
    <div className="mention-actions">
      <div className="mention-actions-seg" role="group" aria-label={t("delegation.mode")}>
        {(["direct", "delegate", "handoff"] as const).map(kind => (
          <button
            key={kind}
            type="button"
            className="mention-actions-btn"
            data-kind={kind}
            aria-pressed={(action?.kind ?? "direct") === kind}
            disabled={sendPending || (kind === "delegate" && !canDelegate)}
            title={kind === "delegate" && !canDelegate
              ? t("delegation.target_restricted", { requester: requesterName, target: targetName })
              : undefined}
            onClick={() => onSelect(kind === "direct" ? null : { kind, requesterId, sessionId, targetId })}
          >
            {kind === "delegate" ? <ActionRoute size={ICON.sm} aria-hidden="true" />
              : kind === "handoff" ? <ActionHandoff size={ICON.sm} aria-hidden="true" />
              : <NavThreads size={ICON.sm} aria-hidden="true" />}
            <span>{t(`delegation.action_${kind}`)}</span>
          </button>
        ))}
      </div>
      {showStatus ? (
        <div className="mention-actions-status" role="status">
          <span className="mention-route-pill" data-tone={statusTone}>{routeText}</span>
          <span className="mention-actions-copy" data-tone={hasAttachmentWarning ? "warn" : undefined}>
            {hintText}
          </span>
        </div>
      ) : null}
    </div>
  );
}
