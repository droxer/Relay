"use client";

import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SessionCapabilities } from "../api";
import { AUTH_CAPABILITIES_QUERY_KEY, AuthSessionClientContext } from "../hooks/useAuthSession";
import { configurePersonalQueryCache } from "../lib/personalQueryCache";
import { TaskReviewProvider } from "./task-record/TaskReviewProvider";

/** Mounted with the Account id as its key. An old request or mutation can
 * only update its old client, never the next Account's personal space. */
export function PersonalSpaceProvider({ client: startupClient, children }: { client?: QueryClient; children: ReactNode }) {
  const authClient = useQueryClient();
  const { data: capabilities } = useQuery<SessionCapabilities>({
    queryKey: AUTH_CAPABILITIES_QUERY_KEY,
    queryFn: () => ({}),
    enabled: false,
    staleTime: Infinity,
  });
  const [client] = useState(() => {
    if (startupClient) return startupClient;
    const scoped = new QueryClient({ defaultOptions: authClient.getDefaultOptions() });
    configurePersonalQueryCache(scoped);
    if (capabilities) scoped.setQueryData(AUTH_CAPABILITIES_QUERY_KEY, capabilities);
    return scoped;
  });
  useLayoutEffect(() => {
    if (capabilities) client.setQueryData(AUTH_CAPABILITIES_QUERY_KEY, capabilities);
  }, [capabilities, client]);
  useEffect(() => () => { if (!startupClient) client.clear(); }, [client, startupClient]);

  return <AuthSessionClientContext.Provider value={authClient}>
    <QueryClientProvider client={client}>
      <TaskReviewProvider>{children}</TaskReviewProvider>
    </QueryClientProvider>
  </AuthSessionClientContext.Provider>;
}
