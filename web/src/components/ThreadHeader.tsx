import type { ReactNode } from "react";
import { ChatSource, chatProviderName } from "./ChatSource";
import { useTranslation } from "react-i18next";
import type { RelaySession } from "../types";
import {
  ICON,
  NavThreads,
} from "./icons";
import { ArtifactNavButton } from "./ArtifactNavButton";
import { Button } from "@/components/ui/button";

export function ThreadHeader({ taskThread = false, activeSession, facts, artifactCount, spaceOpen, threadListHidden, onToggleSpace, onToggleThreadList, onBackToThreads }: {
  /** A thread opened from a backlog task or a routine run. */
  taskThread?: boolean;
  activeSession: RelaySession | undefined;
  /** Task status and the thread details control. */
  facts?: ReactNode;
  artifactCount: number;
  spaceOpen: boolean;
  threadListHidden: boolean;
  onToggleSpace: () => void;
  onToggleThreadList: () => void;
  onBackToThreads: () => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <header className="chat-header">
      <div className="chat-title">
        <Button variant="ghost" className="mobile-back-button" type="button" aria-label={t("nav.threads")} onClick={onBackToThreads}>
          <NavThreads size={ICON.md} /><span>{t("nav.threads")}</span>
        </Button>
        <div className="chat-title-text">
          <h2 title={activeSession ? (activeSession.title?.trim() || activeSession.taskGoal) : undefined}>{activeSession ? (activeSession.title?.trim() || activeSession.taskGoal) : t("thread.new_thread")}</h2>
          <ChatSource name={chatProviderName(activeSession?.chatProvider, i18n.language)} />
          {activeSession?.deletionRequestedAt ? (
            <span className="chat-title-status" role="status">{t("thread.deletion_pending")}</span>
          ) : null}
        </div>
      </div>
      {facts ? <div className="chat-meta">{facts}</div> : null}
      <div className="chat-tools">
        {spaceOpen && !taskThread ? (
          <Button
            variant="icon"
            size="icon"
            type="button"
            className="chat-threadlist-button"
            tooltip={t("space.toggle_threads")}
            aria-expanded={!threadListHidden}
            onClick={onToggleThreadList}
          >
            <NavThreads size={ICON.md} />
          </Button>
        ) : null}
        <ArtifactNavButton
          artifactCount={artifactCount}
          inProject={Boolean(activeSession?.projectId)}
          onOpenArtifacts={onToggleSpace}
          expanded={spaceOpen}
          disabled={!activeSession}
        />
      </div>
    </header>
  );
}
