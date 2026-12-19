import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { apiJson } from "../../api-client/client";
import type { AutomationReport } from "../../domain-types/tasks";
import { Button } from "@/components/ui/button";
import { useDialogs } from "@/components/ui/DialogProvider";

export function ReportHistory({ report, onOpenThread }: {
  report: AutomationReport;
  onOpenThread?: (thread: string) => void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const { confirm } = useDialogs();
  const retry = useMutation({
    mutationFn: (provider: string) => apiJson(
      `/tasks/${report.routineId}/automation/reports/${report.id}/${provider}/retry`, { method: "POST", body: {} }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["task-runs", report.routineId] }),
  });
  return <details className="mt-2 text-sm">
    <summary className="cursor-pointer">{t("reports.report")} · {t("reports." + report.state)}</summary>
    {report.reason && <p>{report.reason}</p>}
    {report.text && <p className="my-2 whitespace-pre-wrap break-words">{report.text}</p>}
    {report.usage?.total ? <p>{t("reports.tokens", { count: report.usage.total })}</p> : null}
    {report.threadId && onOpenThread && <Button type="button" variant="ghost"
      onClick={() => onOpenThread(report.threadId!)}>{t("backlog.open_thread")}</Button>}
    {report.channels.map(({ provider, state }) => <div key={provider} className="flex items-center gap-2">
      {provider === "feishu" ? "Feishu" : "Telegram"} · {t("reports." + state)}
      {["failed", "uncertain"].includes(state) &&
        <Button type="button" variant="outline" disabled={retry.isPending} onClick={async () => {
          if (state === "uncertain" && !await confirm({ title: t("reports.uncertain"), message: t("reports.duplicate"),
            confirmLabel: t("workspace.retry") })) return;
          retry.mutate(provider);
        }}>{t("workspace.retry")}</Button>}
    </div>)}
    {retry.isError && <p role="alert">{t("reports.error")}</p>}
  </details>;
}
