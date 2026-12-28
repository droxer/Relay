import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { projectReportCount } from "../api-client/project-manager";

export function ProjectReportLink({ projectId }: { projectId: string }) {
  const { t } = useTranslation();
  const reports = useQuery({
    queryKey: ["project-report-count", projectId],
    queryFn: ({ signal }) => projectReportCount(projectId, signal),
  });
  return (
    <a className="adm-form-hint" href={`/projects/${encodeURIComponent(projectId)}?tab=automations`}>
      {reports.isError ? t("reports.unavailable") : reports.isPending ? t("reports.loading")
        : t("reports.manage", { count: reports.data.count })}
    </a>
  );
}
