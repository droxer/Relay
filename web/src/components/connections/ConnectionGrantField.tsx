import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { AdminConnect, ChevronDownIcon, ICON } from "../icons";
import { connectionResources, getConnectionGrants, listConnections,
  type ConnectionGrant, type ConnectionTarget, type ServiceConnection } from "../../api-client/connections";
import { initialConnectionScope, mailProviderName } from "../../domain-types/connections";
import { ConnectionProviderMark } from "./ConnectionProviderMark";

interface Props {
  value?: ConnectionGrant[];
  targetType?: ConnectionTarget;
  targetId?: string;
  disabled?: boolean;
  mailOnly?: boolean;
  onChange: (grants: ConnectionGrant[], baseline: string[]) => void;
}

function connectionDisplayName(connection: ServiceConnection): string {
  const mailName = mailProviderName(connection.provider);
  return mailName ? `${mailName} · ${connection.label}` : connection.label;
}

function grantScopeLabel(
  connection: ServiceConnection | undefined,
  grant: ConnectionGrant,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (!grant.resources.length) return t("connections.selection_required_short");
  const isMail = connection ? Boolean(mailProviderName(connection.provider)) : false;
  if (grant.resources.length === 1) {
    const only = grant.resources[0];
    return isMail && only === "inbox" ? t("connections.inbox") : only;
  }
  return t("connections.resources_count", { count: grant.resources.length });
}

export function ConnectionGrantField(props: Props) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const targetType = props.targetType ?? "thread";
  const connections = useQuery({ queryKey: ["connections", "list"], queryFn: listConnections });
  const saved = useQuery({
    queryKey: ["connections", "grants", targetType, props.targetId],
    queryFn: () => getConnectionGrants(targetType, props.targetId!),
    enabled: Boolean(props.targetId),
  });
  const records = (connections.data?.connections ?? []).filter(record => !props.mailOnly || mailProviderName(record.provider));
  const selected = props.value ?? saved.data?.grants ?? [];
  const availableProviders = [...new Set(records.filter(r => r.status === "connected").map(r => r.provider))].slice(0, 4);

  if (connections.isPending && !selected.length) return null;

  if (connections.isSuccess && !records.length && !selected.length) {
    return (
      <div className="connection-grants connection-grants--empty">
        <div className="connection-grants-empty-row">
          <AdminConnect size={ICON.md} className="connection-grants-icon" aria-hidden="true" />
          <div className="connection-grants-empty-copy">
            <span className="connection-grants-title">{t("connections.title")}</span>
            <span className="connection-grants-empty-hint">{t("connections.none_connected")}</span>
          </div>
          <a
            className="connection-grants-empty-link"
            href="/settings/connections"
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("connections.connect")}
          </a>
        </div>
      </div>
    );
  }

  const statusText = selected.length
    ? t("connections.selected", { count: selected.length })
    : props.targetId && props.value === undefined && saved.isPending
      ? t("connections.loading")
      : records.length > 0
        ? t("connections.available_count", { count: records.length })
        : t("connections.none_selected");

  return <details className="connection-grants" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="connection-grants-summary">
      <div className="connection-grants-summary-row">
        <AdminConnect size={ICON.md} className="connection-grants-icon" aria-hidden="true" />
        <span className="connection-grants-title">{t("connections.title")}</span>
        {!expanded && !selected.length && availableProviders.length > 0 && (
          <span className="connection-grants-providers" aria-hidden="true">
            {availableProviders.map(provider => (
              <ConnectionProviderMark key={provider} provider={provider} size={ICON.sm} className="connection-grants-provider-mark" />
            ))}
          </span>
        )}
        <span className="connection-grants-status" data-selected={Boolean(selected.length) || undefined}>{statusText}</span>
        <ChevronDownIcon size={ICON.sm} className="connection-grants-chevron" aria-hidden="true" />
      </div>
      {!expanded && selected.length > 0 && (
        <div className="connection-grants-chips">
          {selected.map(grant => {
            const record = records.find(item => item.id === grant.connectionId);
            return (
              <span key={grant.connectionId} className="connection-grants-chip">
                {record && <ConnectionProviderMark provider={record.provider} size={ICON.xs} className="connection-grants-chip-mark" />}
                <span className="connection-grants-chip-name">{record ? connectionDisplayName(record) : t("connections.status.disconnected")}</span>
                <span className="connection-grants-chip-scope">{grantScopeLabel(record, grant, t)}</span>
              </span>
            );
          })}
        </div>
      )}
    </summary>
    {expanded && <ConnectionGrantContent {...props} targetType={targetType} records={records}
      selected={selected} savedData={saved.data} savedPending={saved.isPending} savedError={saved.error}
      connectionsPending={connections.isPending} connectionsFailed={connections.isError} />}
  </details>;
}

function ConnectionGrantContent({ targetType = "thread", targetId, disabled, onChange, records,
  selected, savedData, savedPending, savedError, connectionsPending, connectionsFailed }: Props & {
  records: ServiceConnection[];
  selected: ConnectionGrant[];
  savedData?: Awaited<ReturnType<typeof getConnectionGrants>>;
  savedPending: boolean;
  savedError: Error | null;
  connectionsPending: boolean;
  connectionsFailed: boolean;
}) {
  const { t } = useTranslation();
  const readonly = disabled || (Boolean(targetId) && (savedPending || Boolean(savedError)))
    || savedData?.readOnly || (savedData?.targetType === "task" && targetType === "thread");
  const update = (connectionId: string, patch: Partial<ConnectionGrant> | null) => {
    if (readonly) return;
    const others = selected.filter(grant => grant.connectionId !== connectionId);
    const prior = selected.find(grant => grant.connectionId === connectionId);
    onChange(patch ? [...others, { connectionId, resources: [], actions: [], ...prior, ...patch }] : others, (savedData?.grants ?? []).map(grant => grant.id!));
  };
  return <div className="connection-grants-body">
      <p className="connections-hint">{t("connections.grant_hint")}</p>
      {savedData?.readOnly && <p>{t("connections.inherited")}</p>}
      {savedData?.targetType === "task" && targetType === "thread" && <p>{t("connections.task_managed")}</p>}
      {(connectionsPending || (targetId && savedPending)) && <p role="status">{t("connections.loading")}</p>}
      {(connectionsFailed || savedError) && <p role="alert">{t("connections.load_failed")}</p>}
      {!connectionsPending && !connectionsFailed && selected.filter(grant => !records.some(c => c.id === grant.connectionId)).map(grant => <p key={grant.connectionId} role="alert">{t("connections.missing")}
        <Button type="button" variant="ghost" disabled={readonly} onClick={() => update(grant.connectionId, null)}>{t("connections.remove")}</Button>
      </p>)}
      {records.map(connection => {
        const grant = selected.find(item => item.connectionId === connection.id);
        const mailName = mailProviderName(connection.provider);
        return <div className="connection-grant" key={connection.id} data-selected={Boolean(grant) || undefined}>
          <label className="connection-choice connection-account"><Checkbox checked={Boolean(grant)} disabled={readonly || connection.status !== "connected"}
            onCheckedChange={checked => update(connection.id, checked ? initialConnectionScope(connection) : null)} />
            <ConnectionProviderMark provider={connection.provider} size={ICON.lg} className="connection-account-mark" />
            <span className="connection-account-copy"><span>{connectionDisplayName(connection)}</span>
              {(!mailName || connection.identity !== connection.label) && <span className="connection-account-identity">{connection.identity}</span>}
            </span>
          </label>
          {connection.status !== "connected" && <p role="alert">{t("connections.status.reconnect_required")}
            {grant && <Button type="button" variant="ghost" disabled={readonly} onClick={() => update(connection.id, null)}>{t("connections.remove")}</Button>}
          </p>}
          {grant && connection.status === "connected" && (
            mailName && connection.readMessageBodies !== undefined
              ? <p className="connections-hint">{t("connections.inbox")} · {grant.actions
                  .filter(action => connection.actions.includes(action))
                  .map(action => t(`connections.action.${action.replaceAll(".", "_")}`)).join(" · ")}</p>
              : <GrantOptions connection={connection} grant={grant} disabled={Boolean(readonly)}
                  onChange={patch => update(connection.id, patch)} />
          )}
        </div>;
      })}
      <a className="connection-grants-footer-link" href="/settings/connections" target="_blank" rel="noopener noreferrer">{t("connections.connect_new_tab")}</a>
  </div>;
}

function GrantOptions({ connection, grant, onChange, disabled }: {
  connection: ServiceConnection; grant: ConnectionGrant; onChange: (patch: Partial<ConnectionGrant>) => void; disabled: boolean;
}) {
  const { t } = useTranslation();
  const resources = useInfiniteQuery({ queryKey: ["connections", "resources", connection.id],
    queryFn: ({ pageParam }) => connectionResources(connection.id, pageParam), initialPageParam: "",
    getNextPageParam: page => page.nextCursor ?? undefined });
  const items = [...new Map((resources.data?.pages.flatMap(page => page.resources) ?? []).map(r => [r.id, r])).values()];
  const toggle = (values: string[], id: string) => values.includes(id) ? values.filter(v => v !== id) : [...values, id];
  const isMail = Boolean(mailProviderName(connection.provider));
  const listAction = `${connection.provider}.list_messages`;
  const bodyAction = `${connection.provider}.get_message`;
  const resourceName = (id: string, name: string) => isMail && id === "inbox" ? t("connections.inbox") : name;
  const toggleAction = (action: string) => {
    const actions = toggle(grant.actions, action);
    onChange({ actions: isMail && !actions.includes(listAction) ? actions.filter(value => value !== bodyAction) : actions });
  };
  return <div className="connection-grant-options">
    {isMail && <p className="connections-hint">{t("connections.mail_shared_with_agent")}</p>}
    <fieldset disabled={disabled}><legend>{t("connections.resources")}</legend>
      {resources.isPending && <p role="status">{t("connections.loading")}</p>}
      {resources.error && <p role="alert">{t("connections.resources_failed")} <Button type="button" variant="outline" onClick={() => void resources.refetch()}>{t("connections.retry")}</Button></p>}
      {!resources.isPending && !resources.error && !items.length && <p>{t("connections.no_resources")}</p>}
      {grant.resources.filter(id => !items.some(item => item.id === id)).map(id => <label className="connection-choice" key={id}>
        <Checkbox checked disabled={disabled} onCheckedChange={() => onChange({ resources: toggle(grant.resources, id) })} />{resourceName(id, id)}
      </label>)}
      {items.map(item => <label className="connection-choice" key={item.id}><Checkbox checked={grant.resources.includes(item.id)} disabled={disabled}
        onCheckedChange={() => onChange({ resources: toggle(grant.resources, item.id) })} />{resourceName(item.id, item.name)}</label>)}
      {resources.hasNextPage && <Button type="button" variant="ghost" disabled={resources.isFetchingNextPage} onClick={() => void resources.fetchNextPage()}>{t("connections.load_more")}</Button>}
    </fieldset>
    <fieldset disabled={disabled}><legend>{t("connections.actions")}</legend>
      {connection.actions.map(action => <label className="connection-choice" key={action}><Checkbox checked={grant.actions.includes(action)}
        disabled={disabled || (isMail && action === bodyAction && !grant.actions.includes(listAction))}
        onCheckedChange={() => toggleAction(action)} />{t(`connections.action.${action.replaceAll(".", "_")}`)}</label>)}
    </fieldset>
    {(!grant.resources.length || !grant.actions.length) && <p role="alert">{t("connections.selection_required")}</p>}
  </div>;
}
