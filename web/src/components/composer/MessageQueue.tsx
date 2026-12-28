import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { stripLeadingQueueMentions, type QueueRecipient, type QueuedMessage } from "../../lib/threadQueue";
import { Button } from "@/components/ui/button";
import { IdentityMark } from "../IdentityMark";
import { ProfileImage } from "../ProfileImage";
import { ActionEdit, ChevronDownIcon, NavMore, ActionRemove, ICON } from "../icons";

/** Pills before the rest fold into a "+N" chip, so the message text keeps the row. */
const MAX_RECIPIENT_PILLS = 2;

/** Future instructions stay on the composer; inspecting them never changes their schedule. */
export function MessageQueue({ messages, running, chat, discussionPaused, pending, paused, waiting, sending, failed, error, recipients = {}, removedAt, onUndo, onResume, onSteer, onEdit, onRevise, onRemove }: {
  messages: readonly QueuedMessage[];
  running: boolean;
  chat?: boolean;
  discussionPaused?: boolean;
  pending?: boolean;
  paused?: boolean;
  waiting?: boolean;
  sending?: string;
  failed?: string;
  error?: string | null;
  recipients?: Record<string, QueueRecipient>;
  removedAt?: string;
  onUndo?: () => void;
  onResume?: () => void;
  onSteer: (id: string) => void;
  onEdit: (id: string) => void;
  onRevise?: (id: string, text: string, revision: number) => Promise<boolean>;
  onRemove: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [foldedRows, setFoldedRows] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  // A changed queue or a newly held row should be visible even after folding.
  const rowKey = JSON.stringify([failed, ...messages.map(m => [m.id, m.deliveryUnknown])]);
  const folded = foldedRows === rowKey;
  const [expiredRemoval, setExpiredRemoval] = useState<string | undefined>();
  const regionId = useId();
  const deadline = removedAt ? Date.parse(removedAt) + 5000 : 0;
  const undoAvailable = !!removedAt && Number.isFinite(deadline) && expiredRemoval !== removedAt;
  useEffect(() => {
    if (!removedAt || !Number.isFinite(deadline)) return;
    const timer = setTimeout(() => setExpiredRemoval(removedAt), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [removedAt, deadline]);
  if (messages.length === 0 && !error && !undoAvailable) return null;
  const status = sending ? "queue.sending"
    : paused ? "queue.paused"
    : chat ? discussionPaused ? "deliberation.on_resume" : "deliberation.after_reply"
    : waiting ? "queue.waiting"
    : running ? "queue.saved"
    : "queue.ready";
  return (
    <section className="message-queue" data-chat={chat || undefined} aria-label={t("queue.title", { count: messages.length })}>
      {messages.length > 0 ? <div className="message-queue-status" role="status">
        <button type="button" className="message-queue-toggle" aria-expanded={!folded}
          aria-controls={regionId} onClick={() => setFoldedRows(folded ? null : rowKey)}>
          {t(status, { count: messages.length })}<ChevronDownIcon size={ICON.sm} aria-hidden="true" />
        </button>
        {paused && messages.some(message => !message.deliveryUnknown) ? <Button type="button" size="xs" variant="ghost" disabled={pending} onClick={onResume}>{t("queue.resume")}</Button> : null}
      </div> : null}
      {running && !chat && messages.length > 0 && !sending && !folded ? (
        <p className="message-queue-guidance">{t("queue.guidance")}</p>
      ) : null}
      {error ? <p className="message-queue-error" role="alert">{error}</p> : null}
      {undoAvailable ? <div className="message-queue-status" role="status">
        <span>{t("queue.removed")}</span>
        <Button type="button" size="xs" variant="ghost" disabled={pending} onClick={onUndo}>{t("queue.undo")}</Button>
      </div> : null}
      <ol id={regionId} hidden={folded} className="message-queue-list">
        {messages.map((message, index) => {
          const open = expanded === message.id;
          const toggle = () => {
            setEditing(null);
            setExpanded(open ? null : message.id);
          };
          const recipientIds = message.addressTeamId ? [message.addressTeamId] : message.addressAgentIds ?? [];
          const shown = recipientIds.slice(0, MAX_RECIPIENT_PILLS);
          const overflow = recipientIds.slice(MAX_RECIPIENT_PILLS).map(id => recipients[id]?.name ?? t("queue.recipient_unavailable"));
          const displayText = chat ? message.text : stripLeadingQueueMentions(message.text, recipientIds, recipients);
          const summaryText = open && !chat ? null : open ? t("queue.collapse_item", { number: index + 1 }) : displayText;
          const previewId = `${regionId}-${index}`;
          return (
            <li key={message.id} className="message-queue-item" data-expanded={open || undefined}>
              <span className="message-queue-glyph" aria-hidden="true">{index + 1}</span>
              <div className="message-queue-content">
                <button type="button" className="message-queue-text" aria-expanded={open}
                  aria-controls={open ? previewId : undefined}
                  aria-label={`${t(open ? "queue.collapse_item" : "queue.preview_item", { number: index + 1 })}: ${message.text}`}
                  onClick={toggle}>
                  {!chat && <span className="message-queue-recipients">
                    {shown.length ? shown.map(id => {
                      const recipient = recipients[id];
                      return (
                        <span
                          key={id}
                          className="message-queue-recipient"
                          data-agent={recipient?.kind === "agent" ? true : undefined}
                          data-unavailable={recipient ? undefined : true}
                        >
                          {recipient ? (
                            <ProfileImage
                              src={recipient.profileImageUrl}
                              alt=""
                              fallback={<IdentityMark kind={recipient.kind} />}
                              className="message-queue-recipient-mark"
                            />
                          ) : null}
                          <span className="message-queue-recipient-name min-w-0 overflow-hidden text-ellipsis" translate={recipient ? "no" : undefined}>
                            {recipient?.kind === "agent" ? <span className="message-queue-recipient-sigil" aria-hidden="true">@</span> : null}
                            {recipient?.name ?? t("queue.recipient_unavailable")}
                          </span>
                        </span>
                      );
                    }) : (
                      <span className="message-queue-recipient" data-room>
                        <span className="message-queue-recipient-name min-w-0 overflow-hidden text-ellipsis">{t("queue.room_recipient")}</span>
                      </span>
                    )}
                    {overflow.length ? <span className="message-queue-recipient" data-overflow title={overflow.join(t("queue.recipient_separator"))}>
                      +{overflow.length}
                    </span> : null}
                  </span>}
                  {summaryText ? <span className="message-queue-summary" dir="auto">{summaryText}</span> : null}
                </button>
              </div>
              {!chat && <Button type="button" size="icon-xs" variant="icon" className="message-queue-more"
                aria-label={t(open ? "queue.collapse_item" : "queue.preview_item", { number: index + 1 })}
                aria-expanded={open} onClick={toggle}><NavMore size={ICON.sm} /></Button>}
              <div className="message-queue-actions flex items-center gap-(--sp-1)">
                {sending === message.id ? <span className="message-queue-held">{t("composer.sending")}</span>
                  : message.deliveryUnknown || failed === message.id ? <>
                  <span className="message-queue-held">{t(message.deliveryUnknown ? "queue.uncertain" : "queue.failed")}</span>
                  <Button type="button" size="xs" variant="ghost" disabled={pending || !!sending}
                    aria-label={t("queue.retry_item", { number: index + 1 })}
                    onClick={() => onSteer(message.id)}>{t("queue.retry")}</Button>
                </> : !chat && <Button type="button" size="xs" variant="ghost"
                  tooltip={running ? t("queue.steer_hint") : undefined}
                  aria-label={t(running ? "queue.steer_item" : "queue.send_item", { number: index + 1 })}
                  disabled={pending || !!sending} onClick={() => onSteer(message.id)}>
                  {running ? t("queue.steer") : t("queue.send_now")}
                </Button>}
                {!chat && !open && !message.deliveryUnknown && <Button type="button" size="icon-xs" variant="icon"
                  aria-label={t(recipientIds.length ? "queue.edit" : "queue.edit_item", { number: index + 1 })}
                  tooltip={t(recipientIds.length ? "queue.edit" : "queue.move_to_draft")}
                  disabled={pending || !!sending} onClick={() => {
                    if (!recipientIds.length) return onEdit(message.id);
                    setExpanded(message.id);
                    setEditing(message.id);
                  }}><ActionEdit size={ICON.sm} /></Button>}
                <Button type="button" size={chat ? "xs" : "icon-xs"} variant="icon"
                  aria-label={t("queue.remove_item", { number: index + 1 })} tooltip={t("queue.remove")}
                  disabled={pending || !!sending} onClick={() => { if (open) toggle(); onRemove(message.id); }}>
                  {chat ? t("queue.remove") : <ActionRemove size={ICON.sm} />}
                </Button>
              </div>
              {open ? <div id={previewId} className="message-queue-preview">
                {chat && recipientIds.length > 0 && (
                  <p translate="no">{recipientIds.map(id => recipients[id]?.name ?? t("queue.recipient_unavailable")).join(t("queue.recipient_separator"))}</p>
                )}
                <p dir="auto">{displayText || message.text}</p>
                {!message.deliveryUnknown && (recipientIds.length ? (
                  <AddressedEditor startEditing={editing === message.id} key={message.id} message={message} onRevise={onRevise}
                    disabled={!!pending || !!sending} />
                ) : (
                  <Button type="button" size="xs" variant="ghost" aria-label={t("queue.edit_item", { number: index + 1 })}
                    disabled={pending || !!sending} onClick={() => onEdit(message.id)}>{t("queue.move_to_draft")}</Button>
                ))}
              </div> : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function AddressedEditor({ message, disabled, onRevise, startEditing }: {
  startEditing: boolean;
  message: QueuedMessage;
  disabled: boolean;
  onRevise?: (id: string, text: string, revision: number) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<{ text: string; revision: number } | null>(startEditing ? { text: message.text, revision: message.revision ?? 0 } : null);
  if (!onRevise) return null;
  if (!draft) return (
    <Button type="button" size="xs" variant="ghost" disabled={disabled}
      onClick={() => setDraft({ text: message.text, revision: message.revision ?? 0 })}>{t("queue.edit")}</Button>
  );
  const stale = draft.revision !== (message.revision ?? 0);
  return (
    <div className="message-queue-editor" onKeyDown={event => event.stopPropagation()}>
      <textarea rows={3} aria-label={t("queue.edit")} value={draft.text} disabled={disabled}
        onChange={event => setDraft({ ...draft, text: event.target.value })} />
      {stale && <p role="alert">{t("queue.errors.changed")}</p>}
      <Button type="button" size="xs" disabled={disabled || stale || !draft.text.trim()}
        onClick={async () => {
          if (await onRevise(message.id, draft.text, draft.revision)) setDraft(null);
        }}>{t("queue.save")}</Button>
      <Button type="button" size="xs" variant="ghost" disabled={disabled}
        onClick={() => setDraft(null)}>{t("queue.cancel")}</Button>
    </div>
  );
}
