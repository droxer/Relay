import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { apiJson } from "../api-client/client";

type Participant = {
  agentId: string;
  status: "pending" | "delivered" | "acknowledged" | "failed" | "cancelled";
  text: string;
};

export function BotDiscussionProgress({ thread, round, names }: {
  thread: string;
  round: string;
  names?: Record<string, string>;
}) {
  const { t } = useTranslation();
  const { data, isError } = useQuery({
    queryKey: ["bot-discussion", thread, round],
    queryFn: ({ signal }) => apiJson<{ participants: Participant[] }>(
      `/threads/${encodeURIComponent(thread)}/deliberations/${encodeURIComponent(round)}/progress`, { signal },
    ),
    refetchInterval: 4000,
    retry: false,
    gcTime: 0,
  });
  if (isError) return <span role="status">{t("deliberation.progress_error")}</span>;
  const rows = data?.participants;
  if (!rows?.length) return null;
  const answered = rows.filter(row => row.status === "acknowledged").length;
  return (
    <div className="bot-discussion-progress">
      <strong role="status">{t("deliberation.progress", { answered, total: rows.length })}</strong>
      <ul>
        {rows.map(row => (
          <li key={row.agentId}>
            <span translate="no">{names?.[row.agentId] ?? t("backlog.agent")}</span>
            <span>{t(`deliberation.delivery_${row.status}`)}</span>
            <span>{row.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
