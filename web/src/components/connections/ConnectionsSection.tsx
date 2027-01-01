import "../../styles/features/preferences.css";
import "../../styles/features/connections.css";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ListSkeleton } from "../ListSkeleton";
import { DetailSkeleton } from "../DetailSkeleton";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { TonePill } from "../StatusPill";
import { RelayEmptyState } from "../RelayEmptyState";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ConnectionProviderMark } from "../connections/ConnectionProviderMark";
import { ICON, NavConnections, NavMore } from "../icons";
import { mailProviderName, readConnectionResult } from "../../domain-types/connections";
import { TASKS_QUERY_KEY } from "../../hooks/useRelayData";
import { TASK_RECORD_QUERY_KEY } from "../../hooks/useTaskRecord";
import { listConnections, listConnectionProviders, startConnection, disconnectConnection, connectionUsage, revokeThreadGrant, getConnectionGrants, saveConnectionGrants } from "../../api-client/connections";

type Authorization = { provider: string; id?: string; readMessageBodies?: boolean };

export function ConnectionsSection() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [removing, setRemoving] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState<string | null>(null);
  const selected = removing ?? inspecting;
  const [consent, setConsent] = useState<Authorization | null>(null);
  const [outcome] = useState(() => typeof window === "undefined" ? null
    : readConnectionResult(new URLSearchParams(window.location.search)));
  const connections = useQuery({ queryKey: ["connections", "list"], queryFn: listConnections });
  const providers = useQuery({ queryKey: ["connections", "providers"], queryFn: listConnectionProviders });
  const usage = useQuery({ queryKey: ["connections", "usage", selected], queryFn: () => connectionUsage(selected!), enabled: Boolean(selected) });
  const revoke = useMutation({
    mutationFn: async (item: Awaited<ReturnType<typeof connectionUsage>>["usage"][number]) => {
      if (!item.grant.id) throw new Error("connection_grants_changed");
      if (item.targetType === "thread") return revokeThreadGrant(item.targetId, item.grant.id);
      const { grants } = await getConnectionGrants(item.targetType, item.targetId);
      if (!grants.some(g => g.id === item.grant.id)) throw new Error("connection_grants_changed");
      return saveConnectionGrants(item.targetType, item.targetId, grants.filter(g => g.id !== item.grant.id), grants);
    },
    onSettled: () => Promise.all([
      client.invalidateQueries({ queryKey: ["connections"] }),
      client.invalidateQueries({ queryKey: TASKS_QUERY_KEY }),
      client.invalidateQueries({ queryKey: [TASK_RECORD_QUERY_KEY] }),
    ]),
  });
  const authorize = useMutation({ mutationFn: ({ provider, id, readMessageBodies }: Authorization) => startConnection(provider, id, readMessageBodies),
    onSuccess: ({ url }) => window.location.assign(url) });
  useEffect(() => {
    if (!outcome) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("connectionResult");
    url.searchParams.delete("connectionResultId");
    window.history.replaceState(window.history.state, "", url);
    void client.invalidateQueries({ queryKey: ["connections"] });
  }, [client, outcome]);
  const disconnect = useMutation({ mutationFn: disconnectConnection, onSuccess: async () => {
    setRemoving(null);
    await Promise.all([
      client.invalidateQueries({ queryKey: ["connections"] }),
      client.invalidateQueries({ queryKey: TASKS_QUERY_KEY }),
      client.invalidateQueries({ queryKey: [TASK_RECORD_QUERY_KEY] }),
    ]);
  } });
  const requestAuthorization = (provider: string, id?: string) => {
    setRemoving(null);
    setInspecting(null);
    authorize.reset();
    if (mailProviderName(provider)) setConsent({ provider, id,
      readMessageBodies: id ? connections.data?.connections.find(item => item.id === id)?.readMessageBodies ?? false : true,
    });
    else {
      setConsent(null);
      authorize.mutate({ provider, id });
    }
  };
  const confirmation = (provider: string, id?: string) => consent?.provider === provider && consent.id === id && (
    <div className="connection-impact" role="group" aria-label={t("connections.mail_consent_title", { provider: mailProviderName(provider) })}>
      <p>{t("connections.mail_consent")}</p>
      <label className="connection-choice"><Checkbox checked disabled />{t("connections.action.gmail_list_messages")}</label>
      <label className="connection-choice">
        <Checkbox checked={consent.readMessageBodies} disabled={authorize.isPending}
          onCheckedChange={checked => setConsent({ ...consent, readMessageBodies: checked })} />
        {t("connections.action.gmail_get_message")}
      </label>
      <p>{t("connections.mail_shared_with_agent")}</p>
      <div className="connection-actions flex flex-wrap gap-(--sp-2)">
        <Button type="button" disabled={authorize.isPending} onClick={() => authorize.mutate(consent)}>
          {t("connections.continue_to_provider", { provider: mailProviderName(provider) })}
        </Button>
        <Button type="button" variant="outline" disabled={authorize.isPending} onClick={() => setConsent(null)}>
          {t("connections.cancel")}
        </Button>
      </div>
    </div>
  );
  if (connections.isPending || providers.isPending) return <ListSkeleton compact rows={3} label={t("connections.loading")} />;
  if (connections.error || providers.error) return <div className="connections-load-error flex flex-wrap items-center gap-(--sp-3)" role="alert">{t("connections.load_failed")} <Button variant="outline" onClick={() => {
    void connections.refetch(); void providers.refetch();
  }}>{t("connections.retry")}</Button></div>;
  const records = connections.data?.connections ?? [];
  const busy = authorize.isPending || disconnect.isPending;
  const connectedMailbox = outcome?.result === "connected"
    ? records.find(record => record.id === outcome.id && record.status === "connected" && mailProviderName(record.provider))
    : undefined;
  return <div className="connections-section">
    {(authorize.error || disconnect.error) && <p role="alert">{t("connections.action_failed")}</p>}
    {outcome && <p role={connectedMailbox || outcome.result === "cancelled" ? "status" : "alert"}>
      {connectedMailbox ? t("connections.authorization_result.connected", { identity: connectedMailbox.identity })
        : t(`connections.authorization_result.${outcome.result === "connected" ? "failed" : outcome.result}`)}
    </p>}
    <section aria-labelledby="your-connections">
      <div className="connections-section-heading">
        <h2 id="your-connections">{t("connections.yours")}</h2>
        <Badge size="compact" className="tnum">{records.length}</Badge>
      </div>
      {!records.length && (
        <RelayEmptyState
          className="connections-empty"
          illustration={<span className="relay-empty-avatar"><NavConnections size={ICON.xl} /></span>}
          title={t("connections.none_connected")}
          body={t("connections.empty")}
          headingLevel={3}
        />
      )}
      {records.map(connection => <div className="connection-row connection-saved-row" key={connection.id}>
        <div className="connection-overview">
          <ConnectionProviderMark provider={connection.provider} size={ICON.xl} className="connection-provider-mark" />
          <div className="connection-identity">
            <span className="pref-option-label primary-label">{connection.label}</span>
            {(connection.identity !== connection.label) &&
              <span className="pref-option-sub">{connection.identity}</span>}
            <div className="connection-status-line"><span>{providers.data?.providers.find(p => p.id === connection.provider)?.name ?? connection.provider}</span>
              <TonePill tone={connection.status === "connected" ? "good" : "warn"} label={t(`connections.status.${connection.status}`)} /></div>
          </div>
        </div>
        <div className="connection-actions flex flex-wrap gap-(--sp-2) connection-saved-actions">
          {connection.status !== "connected" && <Button type="button" variant="outline" className="connection-reconnect" disabled={busy}
            onClick={() => requestAuthorization(connection.provider, connection.id)}>{t("connections.reconnect")}</Button>}
          <DropdownMenu>
            <DropdownMenuTrigger disabled={busy} render={(
              <Button type="button" variant="ghost" size="icon" className="connection-menu-trigger"
                aria-label={t("connections.more_actions", { name: connection.label })}>
                <NavMore size={ICON.md} aria-hidden="true" />
              </Button>
            )} />
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => {
                setRemoving(null);
                setConsent(null);
                revoke.reset();
                setInspecting(connection.id);
              }}>{t("connections.manage_usage")}</DropdownMenuItem>
              {connection.provider === "gmail" && connection.status === "connected" &&
                <DropdownMenuItem onClick={() => requestAuthorization(connection.provider, connection.id)}>
                  {t("connections.reconnect")}
                </DropdownMenuItem>}
              <DropdownMenuItem danger onClick={() => {
                setConsent(null);
                setInspecting(null);
                setRemoving(connection.id);
              }}>{t("connections.disconnect")}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {confirmation(connection.provider, connection.id)}
        {selected === connection.id && <div className="connection-impact" role="group" aria-label={t(removing ? "connections.disconnect" : "connections.manage_usage")}>
          {removing && <p>{t("connections.disconnect_body", { identity: connection.label })}</p>}
          {usage.isPending ? <DetailSkeleton variant="section" label={t("connections.loading")} /> : usage.error
            ? <p role="alert">{t("connections.usage_failed")}</p>
            : <p>{t("connections.used_by", { count: usage.data?.usage.length ?? 0 })}</p>}
          <ul>{usage.data?.usage.map(item => <li key={`${item.targetType}:${item.targetId}`}>
            <a href={item.targetType === "thread" ? `/threads/${item.targetId}` : `/${item.targetType === "automation" ? "automations" : "tasks"}/${item.targetId}`}>
              {t(`connections.targets.${item.targetType}`)} · {item.title || item.targetId}
            </a>
            {item.grant && <>
              <p>{item.grant.resources.join(", ")} · {item.grant.actions.map(action =>
                t(`connections.action.${action.replaceAll(".", "_")}`)).join(", ")}</p>
              <p>{item.lastUsedAt ? t("connections.last_call", {
                time: new Date(item.lastUsedAt).toLocaleString(),
                result: item.lastResult === "ok" ? t("connections.succeeded") : item.lastResult,
              }) : t("connections.not_used")}</p>
              {!removing && !item.readOnly && <Button type="button" variant="outline" disabled={revoke.isPending}
                onClick={() => { if (window.confirm(t("connections.confirm_revoke"))) revoke.mutate(item); }}>
                {t("connections.revoke")}
              </Button>}
            </>}
          </li>)}</ul>
          {!removing && revoke.error && <p role="alert">{t("connections.revoke_failed")}</p>}
          <div className="connection-actions flex flex-wrap gap-(--sp-2)">
            {removing && <Button type="button" variant="destructive" disabled={disconnect.isPending} onClick={() => disconnect.mutate(connection.id)}>{t("connections.confirm_disconnect")}</Button>}
            <Button type="button" variant="outline" disabled={disconnect.isPending} onClick={() => { setRemoving(null); setInspecting(null); }}>{t(removing ? "connections.cancel" : "connections.close_usage")}</Button>
          </div>
        </div>}
      </div>)}
    </section>
    <section aria-labelledby="available-connections">
      <div className="connections-section-heading"><h2 id="available-connections">{t("connections.available")}</h2></div>
      {providers.data?.providers.map(provider => <div className="connection-row connection-service-row" key={provider.id}>
        <div className="connection-overview">
          <ConnectionProviderMark provider={provider.id} size={ICON.xl} className="connection-provider-mark" />
          <div className="connection-identity"><span className="pref-option-label primary-label">{provider.name}</span>
            <span className="pref-option-sub">{t(`connections.provider_hint.${provider.id}`)}</span>
          </div>
        </div>
        {!provider.configured && <Badge variant="neutral" title={t("connections.not_configured")}>{t("connections.unavailable")}</Badge>}
        {provider.configured && <Button type="button" variant="outline" disabled={busy}
          aria-label={`${t("connections.connect")} ${provider.name}`}
          onClick={() => requestAuthorization(provider.id)}>{t(records.some(c => c.provider === provider.id) ? "connections.add_another" : "connections.connect")}</Button>}
        {confirmation(provider.id)}
      </div>)}
    </section>
  </div>;
}
