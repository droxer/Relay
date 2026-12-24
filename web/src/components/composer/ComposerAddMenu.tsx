import chipStyles from "./ComposerConnectionChips.module.css";
import scopeStyles from "./ComposerConnectionScope.module.css";
import styles from "./ComposerAddMenu.module.css";
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { QueryClient, QueryClientContext, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SearchInput } from "@/components/ui/search-input";
import { Tooltip } from "@/components/ui/tooltip";
import { RelayApiError } from "../../api-client/client";
import {
  connectionResources,
  getConnectionGrants,
  listConnections,
  saveConnectionGrants,
  type ConnectionGrant,
  type ServiceConnection,
} from "../../api-client/connections";
import { initialConnectionScope, mailProviderName } from "../../domain-types/connections";
import { ConnectionProviderMark } from "../connections/ConnectionProviderMark";
import {
  ActionAdd,
  ActionPrompt,
  ActionRemove,
  CheckIcon,
  DisclosureChevron,
  ICON,
  NavBack,
  NavConnections,
  StreamAttachment,
} from "../icons";
import type { useComposerImages } from "./ComposerImages";

const CONNECTION_RUNTIMES = new Set(["codex", "claude", "pi", "opencode", "antigravity", "grok"]);
export const CONNECTION_SEARCH_THRESHOLD = 6;
const FALLBACK_QUERY_CLIENT = new QueryClient({ defaultOptions: { queries: { retry: false } } });

export function connectionRuntimeSupported(executorKind: string | null | undefined): boolean {
  return !executorKind || CONNECTION_RUNTIMES.has(executorKind);
}

export function useComposerConnections({
  draftKey,
  sessionId,
  taskId,
  running,
  readOnly = false,
  canEdit = true,
}: {
  draftKey?: string;
  sessionId?: string;
  taskId?: string | null;
  running: boolean;
  readOnly?: boolean;
  canEdit?: boolean;
}) {
  const { t } = useTranslation();
  const providedQueryClient = useContext(QueryClientContext);
  const hasQueryClient = Boolean(providedQueryClient);
  const queryClient = providedQueryClient ?? FALLBACK_QUERY_CLIENT;
  const isExisting = Boolean(sessionId);
  const [stateDraftKey, setStateDraftKey] = useState(draftKey);
  const [draftGrants, setDraftGrants] = useState<ConnectionGrant[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [editingConnectionId, setEditingConnectionId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  if (stateDraftKey !== draftKey) {
    setStateDraftKey(draftKey);
    setDraftGrants([]);
    setMenuOpen(false);
    setEditingConnectionId(null);
    setSaving(false);
    setSaveError(null);
  }

  const savedQuery = useQuery({
    queryKey: ["connections", "grants", "thread", sessionId, taskId, running],
    queryFn: () => getConnectionGrants("thread", sessionId!),
    enabled: hasQueryClient && isExisting,
    retry: false,
  }, queryClient);

  const savedData = savedQuery.data;
  const grants = useMemo(
    () => (isExisting ? (savedData?.grants ?? []) : draftGrants),
    [draftGrants, isExisting, savedData?.grants],
  );
  const shouldLoadConnections = hasQueryClient && (menuOpen || grants.length > 0);

  const connectionsQuery = useQuery({
    queryKey: ["connections", "list"],
    queryFn: listConnections,
    enabled: shouldLoadConnections,
    retry: false,
  }, queryClient);

  const notConfigured = (
    (connectionsQuery.error instanceof RelayApiError && connectionsQuery.error.status === 503)
    || (savedQuery.error instanceof RelayApiError && savedQuery.error.status === 503)
  );

  const records = connectionsQuery.data?.connections ?? [];
  const inherited = Boolean(isExisting && savedData?.readOnly);
  const effectiveReadOnly = readOnly
    || !canEdit
    || notConfigured
    || (isExisting && (savedQuery.isPending || Boolean(savedQuery.error) || inherited));

  const persist = useCallback(async (nextGrants: ConnectionGrant[]): Promise<boolean> => {
    if (effectiveReadOnly || saving) return false;
    setSaveError(null);
    if (!isExisting) {
      setDraftGrants(nextGrants);
      return true;
    }
    setSaving(true);
    try {
      const result = await saveConnectionGrants("thread", sessionId!, nextGrants, savedData?.grants ?? [], savedData?.targetId) as {
        grants?: ConnectionGrant[];
        targetType?: "thread" | "task" | "automation";
        targetId?: string;
      };
      if (!mounted.current) return true;
      const savedGrants = Array.isArray(result?.grants) ? result.grants : nextGrants;
      const actualType = result?.targetType ?? savedData?.targetType ?? (taskId ? "task" : "thread");
      const actualId = result?.targetId ?? savedData?.targetId ?? (taskId ?? sessionId!);
      queryClient.setQueryData(["connections", "grants", "thread", sessionId, taskId, running], {
        grants: savedGrants,
        targetType: actualType,
        targetId: actualId,
        readOnly: false,
      });
      void queryClient.invalidateQueries({ queryKey: ["connections"] });
      return true;
    } catch (cause) {
      void queryClient.invalidateQueries({ queryKey: ["connections", "grants"] });
      if (mounted.current) {
        setSaveError(cause instanceof RelayApiError
          ? cause.message === "connection_grants_changed" ? t("connections.changed") : cause.message
          : t("connections.action_failed"));
      }
      return false;
    } finally {
      if (mounted.current) setSaving(false);
    }
  }, [effectiveReadOnly, isExisting, queryClient, running, savedData, saving, sessionId, t, taskId]);

  const upsertGrant = useCallback(async (grant: ConnectionGrant): Promise<boolean> => {
    const others = grants.filter((item) => item.connectionId !== grant.connectionId);
    return persist([...others, grant]);
  }, [grants, persist]);

  const removeGrant = useCallback(async (connectionId: string): Promise<boolean> => {
    const next = grants.filter((item) => item.connectionId !== connectionId);
    return persist(next);
  }, [grants, persist]);

  const clearDraft = useCallback(() => {
    setDraftGrants([]);
    setSaveError(null);
  }, []);

  const openForConnection = useCallback((connectionId: string) => {
    setSaveError(null);
    setEditingConnectionId(connectionId);
    setMenuOpen(true);
  }, []);

  const setOpen = useCallback((next: boolean) => {
    setMenuOpen(next);
    if (!next) {
      setEditingConnectionId(null);
      setSaveError(null);
    }
  }, []);

  return {
    grants,
    records,
    isExisting,
    notConfigured,
    inherited,
    readOnly: effectiveReadOnly,
    connectionsPending: connectionsQuery.isPending,
    connectionsFailed: connectionsQuery.isError && !notConfigured,
    refetchConnections: connectionsQuery.refetch,
    grantsPending: isExisting && savedQuery.isPending,
    grantsFailed: isExisting && savedQuery.isError && !notConfigured,
    saving,
    saveError,
    clearSaveError: () => setSaveError(null),
    menuOpen,
    setMenuOpen: setOpen,
    editingConnectionId,
    setEditingConnectionId,
    openForConnection,
    upsertGrant,
    removeGrant,
    clearDraft,
  };
}

export type ComposerConnectionsState = ReturnType<typeof useComposerConnections>;

function connectionDisplayName(connection: ServiceConnection): string {
  return mailProviderName(connection.provider) ?? connection.label;
}

function connectionRowSubtitle(
  connection: ServiceConnection,
  grant: ConnectionGrant | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): { text: string; tone?: "warn" | "active" } {
  if (connection.status !== "connected") {
    return { text: t("connections.status.reconnect_required"), tone: "warn" };
  }
  if (grant) {
    return { text: grantScopeSummary(connection, grant, t), tone: "active" };
  }
  const mailName = mailProviderName(connection.provider);
  if (mailName) {
    const permission = connection.readMessageBodies ? "connections.action.gmail_get_message" : "connections.action.gmail_list_messages";
    return { text: `${connection.identity} · ${t(permission)}` };
  }
  const hint = t(`connections.provider_hint.${connection.provider}`, { defaultValue: "" });
  if (connection.identity && hint) return { text: `${connection.identity} · ${hint}` };
  return { text: connection.identity || hint };
}

function grantScopeSummary(
  connection: ServiceConnection | undefined,
  grant: ConnectionGrant,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const isMail = connection ? Boolean(mailProviderName(connection.provider)) : false;
  const resourceLabel = grant.resources.length === 1
    ? (isMail && grant.resources[0] === "inbox" ? t("connections.inbox") : grant.resources[0])
    : t("composer.connections_resource_count", { count: grant.resources.length });
  return resourceLabel;
}

export function ComposerAddMenu({
  imageInput,
  connections,
  disabled,
  imageDisabled,
  uploadUnavailableReason,
  running,
}: {
  imageInput: ReturnType<typeof useComposerImages>;
  connections: ComposerConnectionsState;
  disabled: boolean;
  imageDisabled: boolean;
  uploadUnavailableReason?: string;
  running: boolean;
}) {
  const { t } = useTranslation();
  const fileInput = useRef<HTMLInputElement>(null);
  const reasonId = useId();
  const [searchQuery, setSearchQuery] = useState("");
  const imageBlocked = imageDisabled || !!uploadUnavailableReason || imageInput.busy || imageInput.images.length >= 4;
  const triggerLabel = t("composer.add_menu.trigger");
  const attachLabel = t("composer.attach_image", { defaultValue: "Attach images" });
  const showSearch = connections.records.length >= CONNECTION_SEARCH_THRESHOLD;
  const normalizedQuery = showSearch ? searchQuery.trim().toLowerCase() : "";

  const filteredRecords = useMemo(() => {
    if (!normalizedQuery) return connections.records;
    return connections.records.filter((connection) => {
      const hint = t(`connections.provider_hint.${connection.provider}`, { defaultValue: "" });
      const haystack = [
        connectionDisplayName(connection),
        connection.label,
        connection.identity,
        connection.provider,
        hint,
      ].join(" ").toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [connections.records, normalizedQuery, t]);

  const handleOpenChange = (next: boolean) => {
    if (!next) setSearchQuery("");
    connections.setMenuOpen(next);
  };

  const editingConnection = useMemo(
    () => connections.editingConnectionId
      ? connections.records.find((record) => record.id === connections.editingConnectionId) ?? null
      : null,
    [connections.editingConnectionId, connections.records],
  );
  const editingGrant = useMemo(
    () => connections.editingConnectionId
      ? connections.grants.find((grant) => grant.connectionId === connections.editingConnectionId)
      : undefined,
    [connections.editingConnectionId, connections.grants],
  );

  const missingGrants = useMemo(
    () => !connections.connectionsPending && !connections.connectionsFailed
      ? connections.grants.filter((grant) => !connections.records.some((record) => record.id === grant.connectionId))
      : [],
    [connections.connectionsFailed, connections.connectionsPending, connections.grants, connections.records],
  );

  const triggerButton = (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={styles.trigger}
      disabled={disabled}
      aria-label={triggerLabel}
      title={connections.menuOpen ? undefined : triggerLabel}
      data-active={connections.grants.length > 0 ? "" : undefined}
    >
      <ActionAdd size={ICON.md} aria-hidden="true" />
    </Button>
  );

  return (
    <>
      <input
        ref={fileInput}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        multiple
        hidden
        disabled={imageBlocked}
        onChange={(event) => {
          if (!imageBlocked) void imageInput.add(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      <Popover open={connections.menuOpen} onOpenChange={handleOpenChange}>
        <PopoverTrigger render={triggerButton} />
        <PopoverContent
          className={styles.popover}
          side="top"
          align="start"
          sideOffset={10}
          aria-label={triggerLabel}
        >
          {editingConnection ? (
            <ConnectionScopeView
              connection={editingConnection}
              existingGrant={editingGrant}
              readOnly={connections.readOnly}
              inherited={connections.inherited}
              running={running && connections.isExisting}
              saving={connections.saving}
              saveError={connections.saveError}
              onBack={() => {
                connections.clearSaveError();
                connections.setEditingConnectionId(null);
              }}
              onSave={async (nextGrant) => {
                const ok = await connections.upsertGrant(nextGrant);
                if (ok) connections.setEditingConnectionId(null);
              }}
              onRemove={async () => {
                const ok = await connections.removeGrant(editingConnection.id);
                if (ok) connections.setEditingConnectionId(null);
              }}
            />
          ) : (
            <div className={styles.root}>
              <div className={styles.section}>
                <div className={styles.sectionLabel}>{t("composer.add_menu.add")}</div>
                {uploadUnavailableReason ? (
                  <>
                    <Tooltip content={uploadUnavailableReason}>
                      <span
                        className={styles.tooltipWrap}
                        role="group"
                        tabIndex={0}
                        aria-label={attachLabel}
                        aria-describedby={reasonId}
                      >
                        <button type="button" className={styles.row} disabled>
                          <span className={styles.icon}>
                            <StreamAttachment size={ICON.md} aria-hidden="true" />
                          </span>
                          <span className={styles.copy}>
                            <span className={styles.name}>{attachLabel}</span>
                          </span>
                        </button>
                      </span>
                    </Tooltip>
                    <span id={reasonId} className="sr-only">{uploadUnavailableReason}</span>
                  </>
                ) : (
                  <button
                    type="button"
                    className={styles.row}
                    disabled={imageBlocked}
                    onClick={() => {
                      connections.setMenuOpen(false);
                      fileInput.current?.click();
                    }}
                  >
                    <span className={styles.icon}>
                      <StreamAttachment size={ICON.md} aria-hidden="true" />
                    </span>
                    <span className={styles.copy}>
                      <span className={styles.name}>{attachLabel}</span>
                    </span>
                  </button>
                )}
              </div>

              {!connections.notConfigured || connections.grants.length > 0 ? (
                <div className={`${styles.section} ${styles.sectionConnections}`}>
                  <div className={styles.sectionHead}>
                    <span className={styles.sectionLabel}>{t("connections.title")}</span>
                    {connections.inherited ? (
                      <span className={styles.sectionNote}>{t("composer.connections_read_only")}</span>
                    ) : null}
                  </div>

                  {connections.connectionsPending || connections.grantsPending ? (
                    <p className={styles.status} role="status">{t("connections.loading")}</p>
                  ) : null}

                  {connections.connectionsFailed || connections.grantsFailed ? (
                    <div className={`${styles.status} ${styles.statusError}`} role="alert">
                      <span>{t("connections.load_failed")}</span>
                      <Button type="button" variant="ghost" size="xs" onClick={() => void connections.refetchConnections()}>
                        {t("connections.retry")}
                      </Button>
                    </div>
                  ) : null}

                  {missingGrants.map((grant) => (
                    <div key={grant.connectionId} className={styles.missing} role="alert">
                      <span>{t("connections.missing")}</span>
                      {!connections.readOnly ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={connections.saving}
                          onClick={() => void connections.removeGrant(grant.connectionId)}
                        >
                          {t("connections.remove")}
                        </Button>
                      ) : null}
                    </div>
                  ))}

                  {connections.saveError && <p className={`${scopeStyles.note} ${scopeStyles.noteWarn}`} role="alert">{connections.saveError}</p>}
                  {!connections.connectionsPending && !connections.connectionsFailed && connections.records.length > 0 ? (
                    <>
                      {showSearch ? (
                        <SearchInput
                          className={styles.search}
                          iconSize={ICON.sm}
                          label={t("composer.add_menu.search_connections")}
                          placeholder={t("composer.add_menu.search_connections")}
                          value={searchQuery}
                          onChange={(event) => setSearchQuery(event.currentTarget.value)}
                        />
                      ) : null}
                      {filteredRecords.length > 0 ? (
                        <div className={styles.list} role="list">
                          {filteredRecords.map((connection) => {
                            const grant = connections.grants.find((item) => item.connectionId === connection.id);
                            const subtitle = connectionRowSubtitle(connection, grant, t);
                            const addMailbox = !grant && connection.provider === "gmail";
                            const rowDisabled = connections.saving || (connection.status !== "connected" && !grant)
                              || (connections.readOnly && !grant);
                            return (
                              <div key={connection.id} role="listitem">
                                <button
                                  type="button"
                                  className={styles.row}
                                  data-selected={grant ? "" : undefined}
                                  disabled={rowDisabled}
                                  onClick={() => {
                                    connections.clearSaveError();
                                    if (addMailbox) {
                                      void connections.upsertGrant({ connectionId: connection.id, ...initialConnectionScope(connection) })
                                        .then(ok => { if (ok) handleOpenChange(false); });
                                    } else connections.setEditingConnectionId(connection.id);
                                  }}
                                >
                                  <span className={styles.icon}>
                                    <ConnectionProviderMark provider={connection.provider} size={ICON.lg} className={styles.mark} />
                                  </span>
                                  <span className={styles.copy}>
                                    <span className={styles.name}>{connectionDisplayName(connection)}</span>
                                    {subtitle.text ? (
                                      <span
                                        className={styles.desc}
                                        data-tone={subtitle.tone}
                                      >
                                        {subtitle.text}
                                      </span>
                                    ) : null}
                                  </span>
                                  <span className={styles.trail} aria-hidden="true">
                                    {grant ? <CheckIcon size={ICON.sm} className={styles.check} /> : null}
                                    {!rowDisabled && !addMailbox ? <DisclosureChevron size={ICON.sm} className={styles.chevron} /> : null}
                                  </span>
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <p className={styles.status} role="status">
                          {t("composer.add_menu.no_matching_connections")}
                        </p>
                      )}
                    </>
                  ) : null}

                  {!connections.connectionsPending && !connections.connectionsFailed && connections.records.length === 0 ? (
                    <a
                      href="/connections"
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.row}
                      onClick={() => connections.setMenuOpen(false)}
                    >
                      <span className={styles.icon}>
                        <NavConnections size={ICON.md} aria-hidden="true" />
                      </span>
                      <span className={styles.copy}>
                        <span className={styles.name}>{t("composer.add_menu.connect_service")}</span>
                        <span className={styles.desc}>{t("composer.add_menu.connect_service_hint")}</span>
                      </span>
                      <span className={styles.trail} aria-hidden="true">
                        <ActionPrompt size={ICON.xs} className={styles.chevron} />
                      </span>
                    </a>
                  ) : null}

                  {connections.records.length > 0 ? (
                    <div className={styles.foot}>
                      <a
                        href="/connections"
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.manage}
                        onClick={() => connections.setMenuOpen(false)}
                      >
                        <span>{t("account.manage_connections")}</span>
                        <ActionPrompt size={ICON.xs} aria-hidden="true" />
                      </a>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </PopoverContent>
      </Popover>
    </>
  );
}

function ConnectionScopeView({
  connection,
  existingGrant,
  readOnly,
  inherited,
  running,
  saving,
  saveError,
  onBack,
  onSave,
  onRemove,
}: {
  connection: ServiceConnection;
  existingGrant?: ConnectionGrant;
  readOnly: boolean;
  inherited: boolean;
  running: boolean;
  saving: boolean;
  saveError: string | null;
  onBack: () => void;
  onSave: (grant: ConnectionGrant) => Promise<void>;
  onRemove: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const isMail = Boolean(mailProviderName(connection.provider));
  const [selectedResources, setSelectedResources] = useState<string[]>(() => existingGrant?.resources ?? []);
  const [selectedActions, setSelectedActions] = useState<string[]>(
    () => existingGrant?.actions ?? (isMail ? [] : connection.actions),
  );

  const resources = useInfiniteQuery({
    queryKey: ["connections", "resources", connection.id],
    queryFn: ({ pageParam }) => connectionResources(connection.id, pageParam),
    initialPageParam: "",
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: connection.status === "connected",
  });

  const items = useMemo(
    () => [...new Map((resources.data?.pages.flatMap((page) => page.resources) ?? []).map((item) => [item.id, item])).values()],
    [resources.data?.pages],
  );

  const listAction = `${connection.provider}.list_messages`;
  const bodyAction = `${connection.provider}.get_message`;
  const resourceName = (id: string, name: string) => (isMail && id === "inbox" ? t("connections.inbox") : name);

  const toggleResource = (id: string) => {
    setSelectedResources((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  };

  const toggleAction = (action: string) => {
    setSelectedActions((current) => {
      const next = current.includes(action) ? current.filter((item) => item !== action) : [...current, action];
      return isMail && !next.includes(listAction) ? next.filter((item) => item !== bodyAction) : next;
    });
  };

  const canSave = !readOnly
    && !saving
    && connection.status === "connected"
    && selectedResources.length > 0
    && selectedActions.length > 0;

  return (
    <div className={scopeStyles.scope}>
      <div className={scopeStyles.scopeHead}>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={onBack}
          aria-label={t("composer.add_menu.back")}
        >
          <NavBack size={ICON.sm} aria-hidden="true" />
        </Button>
        <ConnectionProviderMark provider={connection.provider} size={ICON.lg} className={styles.mark} />
        <div className={scopeStyles.scopeTitle}>
          <span className={scopeStyles.scopeName}>{connectionDisplayName(connection)}</span>
          <span className={styles.desc}>{connection.identity}</span>
        </div>
      </div>

      {inherited ? <p className={scopeStyles.note}>{t("connections.inherited")}</p> : null}
      {running && !readOnly ? <p className={scopeStyles.note}>{t("composer.connections_apply_next_run")}</p> : null}
      {connection.status !== "connected" ? (
        <p className={`${scopeStyles.note} ${scopeStyles.noteWarn}`} role="alert">
          {t("connections.status.reconnect_required")}
        </p>
      ) : null}

      {connection.status === "connected" ? (
        <div className={scopeStyles.scopeBody}>
          {isMail ? <p className={scopeStyles.note}>{t("connections.mail_shared_with_agent")}</p> : null}

          <fieldset className={scopeStyles.fieldset} disabled={readOnly || saving}>
            <legend>{t("connections.resources")}</legend>
            {resources.isPending ? <p className={scopeStyles.note} role="status">{t("connections.loading")}</p> : null}
            {resources.error ? (
              <p className={`${scopeStyles.note} ${scopeStyles.noteWarn}`} role="alert">
                {t("connections.resources_failed")}{" "}
                <Button type="button" variant="outline" size="xs" onClick={() => void resources.refetch()}>
                  {t("connections.retry")}
                </Button>
              </p>
            ) : null}
            {!resources.isPending && !resources.error && !items.length ? (
              <p className={scopeStyles.note}>{t("connections.no_resources")}</p>
            ) : null}
            {selectedResources.filter((id) => !items.some((item) => item.id === id)).map((id) => (
              <label className={scopeStyles.choice} key={id}>
                <Checkbox checked disabled={readOnly || saving} onCheckedChange={() => toggleResource(id)} />
                <span>{resourceName(id, id)}</span>
              </label>
            ))}
            {items.map((item) => (
              <label className={scopeStyles.choice} key={item.id}>
                <Checkbox
                  checked={selectedResources.includes(item.id)}
                  disabled={readOnly || saving}
                  onCheckedChange={() => toggleResource(item.id)}
                />
                <span>{resourceName(item.id, item.name)}</span>
              </label>
            ))}
            {resources.hasNextPage ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={resources.isFetchingNextPage}
                onClick={() => void resources.fetchNextPage()}
              >
                {t("connections.load_more")}
              </Button>
            ) : null}
          </fieldset>

          <fieldset className={scopeStyles.fieldset} disabled={readOnly || saving}>
            <legend>{t("connections.actions")}</legend>
            {connection.actions.map((action) => (
              <label className={scopeStyles.choice} key={action}>
                <Checkbox
                  checked={selectedActions.includes(action)}
                  disabled={readOnly || saving || (isMail && action === bodyAction && !selectedActions.includes(listAction))}
                  onCheckedChange={() => toggleAction(action)}
                />
                <span>{t(`connections.action.${action.replaceAll(".", "_")}`)}</span>
              </label>
            ))}
          </fieldset>

          {!readOnly && (!selectedResources.length || !selectedActions.length) ? (
            <p className={`${scopeStyles.note} ${scopeStyles.noteWarn}`} role="status">
              {t("connections.selection_required")}
            </p>
          ) : null}
        </div>
      ) : null}

      {saveError ? <p className={`${scopeStyles.note} ${scopeStyles.noteWarn}`} role="alert">{saveError}</p> : null}

      {!readOnly ? (
        <div className={scopeStyles.scopeActions}>
          {existingGrant ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={saving}
              onClick={() => void onRemove()}
            >
              {t("connections.remove")}
            </Button>
          ) : <span />}
          {connection.status === "connected" ? (
            <Button
              type="button"
              variant="default"
              size="xs"
              disabled={!canSave}
              loading={saving}
              onClick={() => void onSave({
                ...(existingGrant?.id && existingGrant?.revision ? { id: existingGrant.id, revision: existingGrant.revision } : {}),
                connectionId: connection.id,
                resources: selectedResources,
                actions: selectedActions,
              })}
            >
              {t("composer.add_menu.apply")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ComposerConnectionChips({
  connections,
  compatibilityWarning,
}: {
  connections: ComposerConnectionsState;
  compatibilityWarning?: string;
}) {
  const { t } = useTranslation();
  if (!connections.grants.length && !connections.saveError && !compatibilityWarning) return null;

  return (
    <div className={chipStyles.connections}>
      {connections.grants.length > 0 ? (
        <div className={chipStyles.connectionsList} role="list" aria-label={t("connections.title")}>
          {connections.grants.map((grant) => {
            const record = connections.records.find((item) => item.id === grant.connectionId);
            const name = record ? connectionDisplayName(record) : t("connections.title");
            const scope = grantScopeSummary(record, grant, t);
            return (
              <div key={grant.connectionId} className={chipStyles.connectionChip} role="listitem">
                <button
                  type="button"
                  className={chipStyles.connectionChipMain}
                  disabled={!record}
                  onClick={() => { if (record) connections.openForConnection(record.id); }}
                >
                  {record ? (
                    <ConnectionProviderMark provider={record.provider} size={ICON.sm} className={chipStyles.connectionChipMark} />
                  ) : (
                    <NavConnections size={ICON.xs} aria-hidden="true" />
                  )}
                  <span className={chipStyles.connectionChipName}>{name}</span>
                  <span className={chipStyles.connectionChipScope}>{scope}</span>
                </button>
                {!connections.readOnly ? (
                  <button
                    type="button"
                    className={chipStyles.connectionChipRemove}
                    disabled={connections.saving}
                    aria-label={t("composer.remove_connection", { name })}
                    onClick={() => void connections.removeGrant(grant.connectionId)}
                  >
                    <ActionRemove size={ICON.xs} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {compatibilityWarning ? (
        <p className={chipStyles.connectionNotice} role="alert">{compatibilityWarning}</p>
      ) : null}
      {connections.saveError && !connections.menuOpen ? (
        <p className={chipStyles.connectionNotice} role="alert">{connections.saveError}</p>
      ) : null}
    </div>
  );
}
