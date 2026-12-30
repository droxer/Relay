import { useEffect, useId, useState } from "react";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useTranslation } from "react-i18next";
import { stripLeadingQueueMentions, type QueueRecipient, type QueuedMessage } from "../../lib/threadQueue";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { IdentityMark } from "../IdentityMark";
import { ProfileImage } from "../ProfileImage";
import { ActionEdit, ChevronDownIcon, NavMore, ActionRemove, DisclosureChevron, ICON } from "../icons";

/** Pills before the rest fold into a "+N" chip, so the message text keeps the row. */
const MAX_RECIPIENT_PILLS = 2;

function RecipientPills({
  recipientIds,
  recipients,
  showRoomFallback,
  maxPills = MAX_RECIPIENT_PILLS,
}: {
  recipientIds: readonly string[];
  recipients: Record<string, QueueRecipient>;
  showRoomFallback?: boolean;
  maxPills?: number;
}) {
  const { t } = useTranslation();
  const shown = recipientIds.slice(0, maxPills);
  const overflow = recipientIds.slice(maxPills).map(id => recipients[id]?.name ?? t("queue.recipient_unavailable"));
  if (!shown.length && !showRoomFallback) return null;
  return (
    <span className="message-queue-recipients inline-flex items-center gap-(--sp-1) min-w-0">
      {shown.length ? shown.map(id => {
        const recipient = recipients[id];
        return (
          <span
            key={id}
            className="message-queue-recipient inline-flex items-center gap-(--sp-1) min-w-0 whitespace-nowrap"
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
              {recipient?.kind === "agent" ? <span aria-hidden="true">@</span> : null}
              {recipient?.name ?? t("queue.recipient_unavailable")}
            </span>
          </span>
        );
      }) : (
        <span className="message-queue-recipient inline-flex items-center gap-(--sp-1) min-w-0 whitespace-nowrap" data-room>
          <span className="message-queue-recipient-name min-w-0 overflow-hidden text-ellipsis">{t("queue.room_recipient")}</span>
        </span>
      )}
      {overflow.length ? (
        <span className="message-queue-recipient inline-flex items-center gap-(--sp-1) min-w-0 whitespace-nowrap" data-overflow title={overflow.join(t("queue.recipient_separator"))}>
          +{overflow.length}
        </span>
      ) : null}
    </span>
  );
}

function queueRecipients(message: QueuedMessage) {
  return message.addressTeamId ? [message.addressTeamId] : message.addressAgentIds ?? [];
}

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
  onSteer?: (id: string) => void;
  onEdit: (id: string) => void;
  onRevise?: (id: string, text: string, revision: number) => Promise<boolean>;
  onRemove: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const narrow = useMediaQuery("(max-width: 640px)");
  const urgent = Boolean(error || failed || paused || messages.some(m => m.deliveryUnknown));
  const rowKey = JSON.stringify([urgent, ...messages.map(m => m.id)]);
  const [override, setOverride] = useState<{ key: string; folded: boolean } | null>(null);
  if (override && override.key !== rowKey) setOverride(null);
  const folded = !urgent && (override?.key === rowKey ? override.folded : narrow && messages.length >= 2);
  const first = messages[0];
  const preview = folded && first
    ? stripLeadingQueueMentions(first.text, queueRecipients(first), recipients) || first.text
    : null;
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
      {messages.length > 0 ? (
        <div className="message-queue-status flex items-center justify-between gap-(--sp-2) sub-label" role="status">
          <button type="button" className="message-queue-toggle flex min-w-0 flex-1 items-center justify-between gap-(--sp-1) text-start"
            aria-expanded={!folded} aria-controls={regionId} disabled={urgent}
            onClick={() => setOverride({ key: rowKey, folded: !folded })}>
            <span className={folded ? "truncate" : undefined}>{t(status, { count: messages.length })}</span>
            {preview ? <span className="message-queue-next min-w-0 flex-1 truncate" dir="auto">{preview}</span> : null}
            {!urgent && <ChevronDownIcon size={ICON.sm} className={folded ? "shrink-0" : "shrink-0 rotate-180"} aria-hidden="true" />}
          </button>
          {paused && messages.some(message => !message.deliveryUnknown) ? (
            <Button type="button" size="xs" variant="ghost" disabled={pending} onClick={onResume}>
              {t("queue.resume")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {running && onSteer && !chat && messages.length > 0 && !sending && !folded ? (
        <p className="message-queue-guidance detail-hint">{t("queue.guidance")}</p>
      ) : null}
      {error ? <p className="message-queue-error" role="alert">{error}</p> : null}
      {messages.length > 0 ? (
        <ol id={regionId} hidden={folded} className="message-queue-list">
          {messages.map((message, index) => {
            const open = expanded === message.id;
            const toggle = () => {
              setExpanded(open ? null : message.id);
              setEditingId(null);
            };
            const editing = open && editingId === message.id;
            const recipientIds = queueRecipients(message);
            const displayText = chat ? message.text : stripLeadingQueueMentions(message.text, recipientIds, recipients);
            const previewId = `${regionId}-${index}`;
            const showRowRecipients = !chat || (open && recipientIds.length > 0);
            return (
              <li key={message.id} className="message-queue-item" data-expanded={open || undefined}>
                <span className="message-queue-glyph grid place-items-center rounded-full" aria-hidden="true">{index + 1}</span>
                <div className="min-w-0">
                  <button
                    type="button"
                    className="message-queue-text flex items-center gap-(--sp-1-5) w-full min-w-0 overflow-hidden text-start"
                    aria-expanded={open}
                    aria-controls={open ? previewId : undefined}
                    aria-label={`${t(open ? "queue.collapse_item" : "queue.preview_item", { number: index + 1 })}: ${message.text}`}
                    onClick={toggle}
                  >
                    {showRowRecipients ? (
                      <RecipientPills
                        recipientIds={recipientIds}
                        recipients={recipients}
                        showRoomFallback={!chat}
                        maxPills={open && chat ? recipientIds.length : MAX_RECIPIENT_PILLS}
                      />
                    ) : null}
                    {!open && displayText ? (
                      <span className="message-queue-summary block flex-1 min-w-0 truncate" dir="auto">{displayText}</span>
                    ) : null}
                    <DisclosureChevron size={ICON.xs} className="message-queue-chevron shrink-0 text-(--ink-4) transition-transform duration-(--t-fast) ease-(--ease)" aria-hidden="true" />
                  </button>
                </div>
                {!chat && (
                  <Button type="button" size="icon-xs" variant="icon" className="message-queue-more"
                    aria-label={t(open ? "queue.collapse_item" : "queue.preview_item", { number: index + 1 })}
                    aria-expanded={open} onClick={toggle}><NavMore size={ICON.sm} /></Button>
                )}
                <div className="message-queue-actions flex items-center gap-(--sp-1)">
                  {sending === message.id ? (
                    <span className="message-queue-held sub-label">{t("composer.sending")}</span>
                  ) : message.deliveryUnknown || failed === message.id ? (
                    <>
                      <span className="message-queue-held sub-label whitespace-nowrap">{t(message.deliveryUnknown ? "queue.uncertain" : "queue.failed")}</span>
                      {onSteer && <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={pending || !!sending}
                        aria-label={t("queue.retry_item", { number: index + 1 })}
                        onClick={() => onSteer(message.id)}
                      >
                        {t("queue.retry")}
                      </Button>}
                    </>
                  ) : onSteer && !chat && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      tooltip={running ? t("queue.steer_hint") : undefined}
                      aria-label={t(running ? "queue.steer_item" : "queue.send_item", { number: index + 1 })}
                      disabled={pending || !!sending}
                      onClick={() => onSteer(message.id)}
                    >
                      {running ? t("queue.steer") : t("queue.send_now")}
                    </Button>
                  )}
                  {!chat && !open && !message.deliveryUnknown && (
                    <Button type="button" size="icon-xs" variant="icon"
                      aria-label={t(recipientIds.length ? "queue.edit" : "queue.edit_item", { number: index + 1 })}
                      tooltip={t(recipientIds.length ? "queue.edit" : "queue.move_to_draft")}
                      disabled={pending || !!sending} onClick={() => {
                        if (!recipientIds.length) return onEdit(message.id);
                        setExpanded(message.id);
                        setEditingId(message.id);
                      }}><ActionEdit size={ICON.sm} /></Button>
                  )}
                  <Button
                    type="button"
                    size={chat ? "xs" : "icon-xs"}
                    variant={chat ? "ghost" : "icon"}
                    aria-label={t("queue.remove_item", { number: index + 1 })}
                    tooltip={t("queue.remove")}
                    disabled={pending || !!sending}
                    onClick={() => { if (open) toggle(); onRemove(message.id); }}
                  >
                    {chat ? t("queue.remove") : <ActionRemove size={ICON.sm} />}
                  </Button>
                </div>
                {open ? (
                  <div id={previewId} className="message-queue-preview">
                    {!editing ? <p dir="auto">{displayText || message.text}</p> : null}
                    {!message.deliveryUnknown && (recipientIds.length ? (
                      <AddressedEditor
                        key={message.id}
                        startEditing={editing}
                        message={message}
                        onRevise={onRevise}
                        onEditingChange={(active) => setEditingId(active ? message.id : null)}
                        disabled={!!pending || !!sending}
                      />
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label={t("queue.edit_item", { number: index + 1 })}
                        disabled={pending || !!sending}
                        onClick={() => onEdit(message.id)}
                      >
                        {t("queue.move_to_draft")}
                      </Button>
                    ))}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
      {undoAvailable ? (
        <div className="message-queue-undo flex items-center justify-between gap-(--sp-2)" role="status">
          <span>{t("queue.removed")}</span>
          <Button type="button" size="xs" variant="ghost" disabled={pending} onClick={onUndo}>
            {t("queue.undo")}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function AddressedEditor({ message, disabled, onRevise, onEditingChange, startEditing }: {
  startEditing: boolean;
  message: QueuedMessage;
  disabled: boolean;
  onRevise?: (id: string, text: string, revision: number) => Promise<boolean>;
  onEditingChange?: (editing: boolean) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<{ text: string; revision: number } | null>(startEditing ? { text: message.text, revision: message.revision ?? 0 } : null);
  if (!onRevise) return null;
  if (!draft) return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      disabled={disabled}
      onClick={() => {
        setDraft({ text: message.text, revision: message.revision ?? 0 });
        onEditingChange?.(true);
      }}
    >
      {t("queue.edit")}
    </Button>
  );
  const stale = draft.revision !== (message.revision ?? 0);
  const close = () => {
    setDraft(null);
    onEditingChange?.(false);
  };
  return (
    <div className="message-queue-editor grid gap-(--sp-2)" onKeyDown={event => event.stopPropagation()}>
      <Textarea
        rows={3}
        className="message-queue-editor-input"
        aria-label={t("queue.edit")}
        value={draft.text}
        disabled={disabled}
        onChange={event => setDraft({ ...draft, text: event.target.value })}
      />
      {stale && <p className="message-queue-alert" role="alert">{t("queue.errors.changed")}</p>}
      <div className="message-queue-editor-actions flex flex-wrap items-center gap-(--sp-2)">
        <Button
          type="button"
          size="xs"
          disabled={disabled || stale || !draft.text.trim()}
          onClick={async () => {
            if (await onRevise(message.id, draft.text, draft.revision)) close();
          }}
        >
          {t("queue.save")}
        </Button>
        <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={close}>
          {t("queue.cancel")}
        </Button>
      </div>
    </div>
  );
}
