import "../../styles/features/tag-manager.css";
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ListSkeleton } from "../ListSkeleton";
import { Alert } from "@/components/ui/alert";
import { ClearSearchButton } from "../RelayEmptyState";
import { Button } from "@/components/ui/button";
import { Drawer } from "@/components/ui/Drawer";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { TagBadge } from "../TaskTags";
import { ICON, NavMore } from "../icons";
import { RelayApiError } from "../../api-client/client";
import {
  applyTagOperation, createTag, previewTagOperation, type TagApplyResult, type TagEntry,
  type TagExcludedReason, type TagOperation, type TagPreview, type TagRecordGroup, type TagRecord,
} from "../../api-client/tags";
import { TAG_CATALOG_KEY, useTagCatalog } from "../../hooks/useTagCatalog";
import { filterTagEntries, tagErrorKey } from "../../lib/tagCatalog";

type TagAction = { name: string; kind: TagOperation["operation"] };

function errorCode(reason: unknown) {
  return (reason instanceof RelayApiError && reason.code) || "generic";
}

function TagRow({ entry, disabled, onEdit }: {
  entry: TagEntry;
  disabled: boolean;
  onEdit: (action: TagAction, trigger: HTMLButtonElement | null) => void;
}) {
  const { t } = useTranslation();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const edit = (kind: TagAction["kind"]) => onEdit({ name: entry.name, kind }, triggerRef.current);
  return (
    <li className="tag-manager-row">
      <div className="tag-manager-identity">
        <TagBadge tag={entry.name} className="tag-manager-name" />
        <span className="tag-manager-hint">
          {t("tags.manager.usage", { tasks: entry.taskCount, automations: entry.automationCount })}
        </span>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger disabled={disabled} render={
          <Button ref={triggerRef} type="button" size="icon" variant="ghost" className="tag-manager-menu"
            aria-label={t("tags.manager.actions_for", { name: entry.name })}>
            <NavMore size={ICON.md} aria-hidden="true" />
          </Button>
        } />
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => edit("rename")}>{t("tags.manager.rename")}</DropdownMenuItem>
          <DropdownMenuItem onClick={() => edit("merge")}>{t("tags.manager.merge")}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem danger onClick={() => edit("delete")}>{t("tags.manager.delete")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

function TagImpactGroup({ group, summary }: {
  group: TagRecordGroup<TagRecord & { reason?: TagExcludedReason }>;
  summary: string;
}) {
  const { t } = useTranslation();
  if (!group.items.length) return <p className="tag-manager-impact-summary">{summary}</p>;
  return (
    <details className="tag-manager-impact-group" open={group.items.length <= 3}>
      <summary className="tag-manager-impact-summary">{summary}</summary>
      <ul>
        {group.items.map(item => <li key={item.id}>
          {item.title}
          {item.reason ? <span className="tag-manager-hint">{t(`tags.manager.reasons.${item.reason}`)}</span> : null}
        </li>)}
      </ul>
      {group.itemsTruncated ? <p className="tag-manager-hint">{t("tags.manager.examples_limited")}</p> : null}
    </details>
  );
}

function TagOperationDrawer({ action, entries, open, onClose, onClosed, finalFocus, onApplied }: {
  action: TagAction;
  entries: TagEntry[];
  open: boolean;
  onClose: () => void;
  onClosed: () => void;
  finalFocus: () => HTMLElement | true;
  onApplied: (result: TagApplyResult) => Promise<void>;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const fieldId = `${formId}-target`;
  const listId = `${formId}-targets`;
  const [kind, setKind] = useState(action.kind);
  const [target, setTarget] = useState(action.kind === "rename" ? action.name : "");
  const [preview, setPreview] = useState<{ operation: TagOperation; result: TagPreview } | null>(null);
  const [error, setError] = useState<string>();
  const targetRef = useRef<HTMLInputElement>(null);
  const impactRef = useRef<HTMLDivElement>(null);
  const actionRef = useRef<HTMLButtonElement>(null);

  const inspect = useMutation({
    mutationFn: (operation: TagOperation) => previewTagOperation(operation),
    onSuccess: (result, operation) => setPreview({ result, operation }),
    onError: (reason) => setError(errorCode(reason)),
  });
  const apply = useMutation({
    mutationFn: ({ operation, result }: NonNullable<typeof preview>) => applyTagOperation(operation, result.previewToken),
    onSuccess: onApplied,
    onError: (reason) => {
      setPreview(null);
      setError(errorCode(reason));
    },
  });
  const busy = inspect.isPending || apply.isPending;
  const deleting = kind === "delete";
  const title = t(`tags.manager.action_title.${kind}`);
  const affected = preview?.result.affected;
  const excluded = preview?.result.excluded;

  useLayoutEffect(() => {
    if (!open || busy) return;
    if (preview) impactRef.current?.focus({ preventScroll: true });
    else if (apply.isError) actionRef.current?.focus();
  }, [apply.isError, busy, open, preview]);

  function inspectOperation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || preview || (!deleting && !target.trim())) return;
    setError(undefined);
    const name = action.name;
    const operation: TagOperation = deleting ? { operation: "delete", name }
      : kind === "merge" ? { operation: "merge", sources: [name], target }
      : { operation: "rename", name, newName: target };
    inspect.mutate(operation);
  }

  function requestClose() {
    if (!busy) onClose();
  }

  function reviseTarget() {
    setPreview(null);
    setError(undefined);
    requestAnimationFrame(() => targetRef.current?.focus());
  }

  return (
    <Drawer open={open} onClose={requestClose} onClosed={onClosed} finalFocus={finalFocus}
      title={title} subtitle={<TagBadge tag={action.name} className="tag-manager-name" />} width="form"
      footerNotice={error ? <Alert variant="boxed">{t(tagErrorKey(error))}</Alert> : undefined}
      footer={<>
        <Button type="button" size="cta" variant="ghost" disabled={busy} onClick={requestClose}>
          {t("tags.manager.cancel")}
        </Button>
        {preview ? (
          <Button key="apply" type="button" size="cta" variant={deleting ? "destructive" : "default"} loading={apply.isPending} disabled={busy}
            onClick={() => apply.mutate(preview)}>{title}</Button>
        ) : (
          <Button key="preview" ref={actionRef} type="submit" form={formId} size="cta" loading={inspect.isPending}
            disabled={busy || (!deleting && !target.trim())}>{t("tags.manager.preview")}</Button>
        )}
      </>}>
      <form id={formId} className="tag-manager-operation" onSubmit={inspectOperation}>
        {deleting ? <p className="tag-manager-hint">{t("tags.manager.delete_hint")}</p> : null}
        {preview && affected && excluded ? (
          <div ref={impactRef} className="tag-manager-impact" tabIndex={-1} role="group" aria-label={t("tags.manager.preview")}>
            {!deleting ? (
              <div className="tag-manager-preview-target">
                <span>{t("tags.manager.target_name")}</span>
                <TagBadge tag={preview.result.catalog.saves ?? target.trim()} className="tag-manager-name" />
                <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={reviseTarget}>{t("tags.manager.back")}</Button>
              </div>
            ) : null}
            <TagImpactGroup group={affected} summary={t("tags.manager.affected", { tasks: affected.taskCount, automations: affected.automationCount })} />
            {excluded.taskCount > 0 || excluded.automationCount > 0 ? (
              <TagImpactGroup group={excluded} summary={t("tags.manager.excluded", { tasks: excluded.taskCount, automations: excluded.automationCount })} />
            ) : null}
          </div>
        ) : !deleting ? (
          <Field label={t("tags.manager.target_name")} wrapper="div" htmlFor={fieldId}>
            <Input ref={targetRef} id={fieldId} list={kind === "merge" ? listId : undefined}
              value={target} disabled={busy} autoComplete="off" spellCheck={false} data-modal-initial-focus
              onChange={event => { setTarget(event.target.value); setError(undefined); }} />
            {kind === "merge" ? <datalist id={listId}>
              {entries.filter(entry => entry.name !== action.name).map(entry => <option value={entry.name} key={entry.name} />)}
            </datalist> : null}
            {error === "tag_exists" && kind === "rename" ? (
              <Button type="button" variant="outline" className="tag-manager-merge-offer" disabled={busy}
                onClick={() => { setKind("merge"); reviseTarget(); }}>{t("tags.manager.offer_merge")}</Button>
            ) : null}
          </Field>
        ) : null}
      </form>
    </Drawer>
  );
}

export function TagsSection() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const catalog = useTagCatalog();
  const [search, setSearch] = useState("");
  const [name, setName] = useState("");
  const [action, setAction] = useState<TagAction | null>(null);
  const [actionOpen, setActionOpen] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const [notice, setNotice] = useState("");
  const createId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const createRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);

  const create = useMutation({
    mutationFn: (nextName: string) => createTag(nextName),
    onSuccess: async () => {
      setName("");
      setSearch("");
      setNotice(t("tags.manager.created"));
      await client.invalidateQueries({ queryKey: TAG_CATALOG_KEY });
      requestAnimationFrame(() => createRef.current?.focus());
    },
    onError: (reason) => setCreateError(errorCode(reason)),
  });

  function createNewTag(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (create.isPending || !name.trim()) return;
    setCreateError(undefined);
    setNotice("");
    create.mutate(name);
  }

  function openEditor(next: TagAction, trigger: HTMLButtonElement | null) {
    returnFocus.current = trigger;
    setAction(next);
    setActionOpen(true);
    setNotice("");
  }

  async function updateCatalog(result: TagApplyResult) {
    await client.cancelQueries({ queryKey: TAG_CATALOG_KEY });
    client.setQueryData(TAG_CATALOG_KEY, { tags: result.tags, total: result.tags.length });
    setActionOpen(false);
    setNotice(t("tags.manager.applied"));
    await Promise.all([["relay", "tasks"], ["tasks"], ["task-record"], ["task-events"], ["task-activity"]]
      .map(queryKey => client.invalidateQueries({ queryKey })));
  }

  if (!catalog.data) {
    return catalog.isError ? (
      <div className="tag-manager-load">
        <Alert>{t("tags.manager.load_failed")}</Alert>
        <Button type="button" variant="outline" loading={catalog.isFetching} onClick={() => void catalog.refetch()}>{t("tags.manager.retry")}</Button>
      </div>
    ) : <ListSkeleton compact rows={4} label={t("tags.manager.loading")} />;
  }
  const entries = catalog.data.tags;
  const shown = filterTagEntries(entries, search);

  return (
    <div className="tag-manager">
      <p className="tag-manager-hint">{t("tags.manager.intro")}</p>
      <form className="tag-manager-create" onSubmit={createNewTag} aria-busy={create.isPending}>
        <label htmlFor={createId}>{t("tags.manager.new_name")}</label>
        <div className="tag-manager-controls">
          <Input ref={createRef} id={createId} value={name} disabled={create.isPending} autoComplete="off" spellCheck={false}
            aria-describedby={createError ? `${createId}-error` : undefined}
            onChange={event => { setName(event.target.value); setCreateError(undefined); }} />
          <Button type="submit" loading={create.isPending} disabled={!name.trim()}>{t("tags.manager.create")}</Button>
        </div>
        {createError ? <Alert id={`${createId}-error`}>{t(tagErrorKey(createError))}</Alert> : null}
      </form>
      {entries.length ? <Input ref={searchRef} type="search" aria-label={t("tags.manager.search")} placeholder={t("tags.manager.search")}
        value={search} autoComplete="off" spellCheck={false} onChange={event => setSearch(event.target.value)} /> : null}
      <p className="tag-manager-notice" role="status">{notice}</p>
      {!entries.length ? <p className="tag-manager-hint">{t("tags.manager.empty")}</p>
        : !shown.length ? <div>
          <p className="tag-manager-hint">{t("tags.manager.no_results")}</p>
          <ClearSearchButton onClear={() => { setSearch(""); searchRef.current?.focus(); }} />
        </div>
        : <ul className="tag-manager-list">
          {shown.map(entry => <TagRow key={entry.name} entry={entry} disabled={create.isPending} onEdit={openEditor} />)}
        </ul>}
      {action ? <TagOperationDrawer key={`${action.kind}:${action.name}`} action={action} entries={entries} open={actionOpen}
        onClose={() => setActionOpen(false)} onClosed={() => setAction(null)} onApplied={updateCatalog}
        finalFocus={() => returnFocus.current?.isConnected ? returnFocus.current : searchRef.current ?? createRef.current ?? true} /> : null}
    </div>
  );
}
