import { useMutation } from "@tanstack/react-query";
import { sendProjectTestReport } from "../../api-client/project-manager";

export function useProjectTestReport(projectId: string) {
  return useMutation({ mutationFn: () => sendProjectTestReport(projectId) });
}
