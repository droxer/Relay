import { defineConfig } from "@playwright/test";

const port = process.env.RELAY_E2E_PORT ?? "5124";

export default defineConfig({
  testDir: "./e2e",
  testMatch: ["coreVisual.spec.ts", "stepFollowUp.spec.ts", "usability.spec.ts", "skillAuthorization.spec.ts", "threadQueue.spec.ts", "routes.spec.ts", "draftProject.spec.ts", "inlineNotices.spec.ts", "projectFiles.spec.ts", "connections.spec.ts", "tags.spec.ts", "projectManager.spec.ts", "githubConnection.spec.ts", "tasksWorkspace.spec.ts", "projectTasks.spec.ts", "taskAttachments.spec.ts", "computerConnection.spec.ts", "executionRecovery.spec.ts", "frontendRecovery.spec.ts", "taskKanban.spec.ts", "filterChips.spec.ts", "surfaceLayout.spec.ts", "performance.spec.ts", "teamCollaboration.spec.ts", "teamWorkflows.spec.ts", "workflowExecution.spec.ts", "teamHandoff.spec.ts", "awaitingInput.spec.ts", "agentResume.spec.ts", "taskStatus.spec.ts", "taskManualDone.spec.ts", "defaultAgentsPrompt.spec.ts", "home.spec.ts"],
  fullyParallel: true,
  workers: 2,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    headless: true,
    // These flows mock API responses in the page. A controlling service
    // worker can bypass that interception; PWA behavior has its own suite.
    serviceWorkers: "block",
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH },
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node e2e/serve.mjs",
    url: `http://127.0.0.1:${port}`,
    // Another worktree can own this port and serve a different export.
    reuseExistingServer: false,
  },
});
