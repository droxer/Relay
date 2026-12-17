import { useQuery } from "@tanstack/react-query";
import { channelOptions } from "../api-client/project-manager";
import { CHANNELS_ENABLED } from "../lib/features";
import type { ProjectListItem } from "../types";

export type ProjectChannelProvider = "feishu" | "telegram";

export function useProjectChannelOptions(project: ProjectListItem, provider: ProjectChannelProvider, enabled = true) {
  return useQuery({
    queryKey: ["channel-project", provider, project.id, project.version],
    queryFn: ({ signal }) => channelOptions(project.id, provider, signal),
    enabled: CHANNELS_ENABLED && enabled,
  });
}
