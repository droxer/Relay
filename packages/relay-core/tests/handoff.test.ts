import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { DaemonGeneratedFile } from "../src/daemon-node-protocol.js";
import {
  AGENT_NAMES,
  type AgentState,
  type AgentName,
  agentNameList,
  buildClaudeCommand,
  buildCodexCommand,
  buildOpenCodeCommand,
  buildPiCommand,
  buildPiPreflightCommand,
  claudeNode,
  claudeTaskPrompt,
  ClaudeStreamRenderer,
  codexTaskPrompt,
  CodexStreamRenderer,
  extractTokenUsageFromJsonl,
  freshTokens,
  mergeTokenUsage,
  failureCount,
  formatClaudeJsonLine,
  formatCodexJsonLine,

  formatPiJsonLine,
  getAgent,

  agentCredentialEnv,
  agentCredentialEnvNames,
  allAgentCredentialEnvNames,
  agentTranscriptLimit,
  guestCodexConfigToml,
  guestAgentEnv,
  guestPiAuthJson,
  guestPiModelsJson,
  hostWorkspacePath,
  isAgentName,
  JsonLineRenderer,
  materializeEvents,
  piTaskPrompt,
  PiStreamRenderer,
  PlainTextStreamRenderer,
  relayEvent,
  runAgentNode,
  StderrLineRenderer,
  withFailure,
  roleTitle,
} from "../src/index.js";
import {
  BoxLiteExecutionManager,
  collectExecution,
  ensureAgentReady,
  ensureLocalDevboxOci,
  localProcessExecStream,
  prepareGuestAgentAuth,
  resetAgentReadiness,
  setSessionBox,
  type ExecutionManager,
} from "../../relay-daemon/src/index.js";

function codexStdout(message: string): string {
  return JSON.stringify({
    type: "item.completed",
    item: {
      type: "agent_message",
      text: message,
    },
  });
}

/**
 * These generic calls do not attach ACP adapters. Antigravity always needs an
 * adapter, as does OpenCode when a native local run can ask for approval.
 */
function refusedWithoutAdapter(agent: AgentName): boolean {
  return agent === "antigravity" || agent === "grok" || (agent === "opencode"
    && process.env.RELAY_RUN_AS_CURRENT_USER === "1"
    && (process.env.RELAY_LOCAL_PERMISSION_POLICY ?? "native") === "native");
}

function state(overrides: Partial<AgentState> = {}): AgentState {
  return {
    task_goal: "task",
    agent_logs: [],
    last_exit_code: 0,
    agent_failures: {},
    ...overrides,
  };
}

function withEnv<T>(env: NodeJS.ProcessEnv, fn: () => T): T {
  const oldEnv = process.env;
  process.env = { ...env };
  try {
    return fn();
  } finally {
    process.env = oldEnv;
  }
}

async function withEnvAsync<T>(env: NodeJS.ProcessEnv, fn: () => Promise<T>): Promise<T> {
  const oldEnv = process.env;
  process.env = { ...env };
  try {
    return await fn();
  } finally {
    process.env = oldEnv;
  }
}

function runShellCommand(command: string, env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync("bash", ["-c", command], {
    cwd: env.RELAY_AGENT_WORKSPACE,
    env: env as Record<string, string>,
    encoding: "utf8",
  });
  return {
    exit_code: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
    error_message: result.error?.message,
  };
}

function writeFakePi(path: string): void {
  writeFileSync(path, [
    "#!/bin/sh",
    "if [ \"$1\" = \"--help\" ]; then printf '%s\\n' \"$PI_HELP_TEXT\"; exit 0; fi",
    "flag=",
    "prev=",
    "for arg in \"$@\"; do",
    "  if [ \"$prev\" = \"--mode\" ] && [ \"$arg\" = \"json\" ]; then flag=json; fi",
    "  case \"$arg\" in -P|--print-streaming) flag=streaming ;; -p|--print) flag=print ;; esac",
    "  prev=\"$arg\"",
    "done",
    "printf '%s\\n' \"$flag\"",
    "test -n \"$flag\"",
  ].join("\n"));
  chmodSync(path, 0o755);
}

describe("adaptive agent execution", () => {
  it("runs every registered agent", async () => {
    for (const agent of AGENT_NAMES) {
      if (refusedWithoutAdapter(agent)) continue;
      const stdout = agent === "codex"
        ? `${codexStdout("Blocking issue found.")}\n`
        : "Blocking issue found.\n";
      const patch = await runAgentNode(agent, state({ task_goal: "Fix auth" }), {
        sink: () => undefined,
        execStream: async (cmd, args) => {
          assert.equal(cmd, "bash");
          assert.doesNotMatch(args?.[1] ?? "", /RELAY_REVIEW_VERDICT/);
          return { exit_code: 0, stdout, stderr: "" };
        },
      });

      assert.equal(patch.last_exit_code, 0);
      assert.equal(patch.agent_failures?.[agent], 0);
      assert.match(patch.agent_logs?.[0] ?? "", /Blocking issue found/);
      assert.equal("review_verdict" in patch, false);
      assert.equal("review_feedback" in patch, false);
    }
  });

  it("asks every agent CLI for unbuffered output so it streams over a pipe", async () => {
    for (const agent of AGENT_NAMES) {
      if (refusedWithoutAdapter(agent)) continue;
      let env: Record<string, string> | undefined;
      await runAgentNode(agent, state({ task_goal: "Fix auth" }), {
        sink: () => undefined,
        execStream: async (_cmd, _args, options) => {
          env = options?.env;
          return { exit_code: 0, stdout: "", stderr: "" };
        },
      });

      assert.equal(env?.PYTHONUNBUFFERED, "1", agent);
    }
  });

  it("marks a non-zero exit as a failure for every agent", async () => {
    for (const agent of AGENT_NAMES) {
      if (refusedWithoutAdapter(agent)) continue;
      const patch = await runAgentNode(agent, state({ task_goal: "Fix auth" }), {
        sink: () => undefined,
        execStream: async () => ({ exit_code: 1, stdout: "", stderr: "boom" }),
      });

      assert.equal(patch.last_exit_code, 1);
      assert.equal(patch.agent_failures?.[agent], 1);
    }
  });

  it("uses Pi's last assistant outcome when JSON mode exits zero", async () => {
    const failed = { type: "turn_end", message: { role: "assistant", stopReason: "error", errorMessage: "Provider disconnected" } };
    const recovered = { type: "turn_end", message: { role: "assistant", stopReason: "stop" } };
    for (const retrySucceeded of [false, true]) {
      const patch = await runAgentNode("pi", state(), {
        execStream: async (_cmd, _args, options) => {
          const first = JSON.stringify(failed) + "\n";
          options?.stdoutRenderer?.(first.slice(0, 25));
          options?.stdoutRenderer?.(first.slice(25));
          const stdout = retrySucceeded ? JSON.stringify(recovered) + "\n" : "";
          if (stdout) options?.stdoutRenderer?.(stdout);
          // The bounded log may have discarded the failure frame.
          return { exit_code: 0, stdout, stderr: "" };
        },
      });
      assert.equal(patch.last_exit_code, retrySucceeded ? 0 : 1);
      assert.equal(patch.agent_failures?.pi, retrySucceeded ? 0 : 1);
      if (!retrySucceeded) assert.match(patch.agent_logs?.[0] ?? "", /Provider disconnected/);
    }
  });

  it("builds commands for every agent without a verdict marker", () => withEnv({ PATH: process.env.PATH }, () => {
    const taskState = state({ task_goal: "Handle auth" });
    for (const [agent, command] of [
      ["claude", buildClaudeCommand(taskState)],
      ["codex", buildCodexCommand(taskState)],
      ["pi", buildPiCommand(taskState)],
      ["opencode", buildOpenCodeCommand(taskState)],
    ] as Array<[AgentName, string]>) {
      assert.match(command, new RegExp(agent));
      assert.match(command, /Handle auth/);
      assert.doesNotMatch(command, /RELAY_REVIEW_VERDICT/);
    }
  }));
});

describe("prompts", () => {
  it("applies the logical-agent identity and personality to every runtime", () => withEnv({ PATH: process.env.PATH }, () => {
    const logicalAgentState = state({
      task_goal: "Implement the endpoint",
      agent_display_name: "Sentinel",
      agent_instructions: "Act as the user's security reviewer.",
    });
    const builders = [
      ["Claude", buildClaudeCommand],
      ["Codex", buildCodexCommand],
      ["Pi", buildPiCommand],
      ["OpenCode", buildOpenCodeCommand],
    ] as const;

    for (const [label, buildCommand] of builders) {
      const command = buildCommand(logicalAgentState);
      assert.match(
        command,
        /\[Agent identity\]\nYour name is Sentinel\./,
        `${label} should identify the logical agent by its display name`,
      );
      assert.match(
        command,
        /\[Agent personality\]\nApply this personality consistently throughout the task\./,
        `${label} should explicitly apply the agent personality`,
      );
      assert.ok(
        command.indexOf("[Agent identity]")
          < command.indexOf("[Agent personality]"),
        `${label} should place the identity before the personality`,
      );
      assert.ok(
        command.indexOf("[Agent personality]")
          < command.indexOf("Implement the endpoint"),
        `${label} should place the personality before the user task`,
      );
    }
  }));
  it("describes the shared thread workspace and the agent's private home", () => {
    const sharedWorkspaceState = state({
      task_goal: "Draft the report",
      agent_home_subdir: "agents/agent-YWdlbnRfMQ",
    });

    const prompt = claudeTaskPrompt(sharedWorkspaceState);

    assert.match(prompt, /\[Workspace\]\n.*execution workspace/);
    assert.match(prompt, /Your private directory is `agents\/agent-YWdlbnRfMQ\/`/);
    assert.match(prompt, /\[User\]\nDraft the report$/);
  });
  it("tells a team member which role it is playing", () => {
    const reviewerState = state({
      task_goal: "Ship the endpoint",
      agent_role: "reviewer",
    });

    {
      const command = buildClaudeCommand(reviewerState);
      assert.match(
        command,
        /\[Role\]\nYou are the Code Reviewer on this task\./,
      );
      assert.match(
        command,
        /Follow the assigned scope and workflow/,
      );
    }
  });
  it("gives release work a bounded handoff without authorizing deployment", () => {
    const release = state({ task_goal: "Prepare release", agent_role: "devops", agent_sdlc_stage: "deployment" });
    assert.doesNotMatch(claudeTaskPrompt({ ...release, work_kind: "coordination" }), /SDLC stage: deployment/);
    for (const prompt of [claudeTaskPrompt(release), codexTaskPrompt(release)]) {
      assert.match(prompt, /SDLC stage: deployment/);
      assert.match(prompt, /monitoring and rollback/);
      assert.match(prompt, /Deploy only with authorization/);
    }
  });
  it("falls back to the role id for a role without a title", () => {
    assert.equal(roleTitle("fixer"), "Bug Fixer");
    assert.equal(roleTitle("auditor"), "auditor");
  });
  it("names each engineering specialty in the Agent prompt", () => {
    assert.equal(roleTitle("frontend_engineer", "senior"), "Senior Frontend Engineer");
    assert.equal(roleTitle("backend_engineer"), "Backend Engineer");
    assert.equal(roleTitle("fullstack_engineer"), "Full-Stack Engineer");
  });
  it("scopes a team member to its explicit assignment brief", () => {
    const assignedState = state({
      task_goal: "Ship the endpoint",
      assignment_brief: "Implement only the database migration and its tests.",
      team_phase: "execution",
    });

    const prompt = claudeTaskPrompt(assignedState);

    assert.match(prompt, /\[Your assignment\]/);
    assert.match(prompt, /Implement only the database migration and its tests\./);
    assert.match(prompt, /\[Team phase\]\nThis assignment is in the execution phase\./);
    assert.ok(
      prompt.indexOf("[Your assignment]") < prompt.indexOf("[User]"),
      "the assignment boundary should precede the shared team goal",
    );
  });
  it("tells a project run what the project is for, ahead of its role", () => {
    const prompt = claudeTaskPrompt(state({
      task_goal: "Add the pricing page",
      project_brief: "Project: Website launch\nGoal: Ship the marketing site by Friday",
      agent_role: "implementer",
    }));

    assert.match(prompt, /\[Project\]\nProject: Website launch\nGoal: Ship the marketing site by Friday/);
    assert.match(prompt, /follow its standing context unless the user overrides it/);
    assert.ok(
      prompt.indexOf("[Project]") < prompt.indexOf("[Role]"),
      "the project frames the role",
    );
  });
  it("asks a setup round to draft a proposal rather than start the work", () => {
    const prompt = claudeTaskPrompt(state({
      task_goal: "Set up this project: launch the site",
      project_setup: {
        file: ".relay/project-setup-run-1.json",
        intent: "Launch the marketing site",
        candidates: [{ agentId: "agent-1", name: "Ada", executorKind: "claude", defaultRole: "planner" }],
        roles: ["implementer", "planner"],
        previousProposal: { name: "Old plan" },
      },
    }));

    assert.match(prompt, /\[Project setup\]/);
    assert.match(prompt, /Do not start the project's work/);
    assert.match(prompt, /The owner's intent: Launch the marketing site/);
    assert.match(prompt, /"agentId":"agent-1"/);
    assert.match(prompt, /Each Agent keeps its existing role and level/);
    assert.match(prompt, /"members": \[\{"agentId": "<agentId>", "instructions":/);
    assert.doesNotMatch(prompt, /"responsibilities"/);
    assert.match(prompt, /Settle the goal first/);
    assert.match(prompt, /name the project after that goal/);
    assert.match(prompt, /\{"goal": "[^"]*", "name": "[^"]*derived from the goal>"/, "the goal is written before the name derived from it");
    assert.match(prompt, /Your previous proposal, to revise per the owner's note: \{"name":"Old plan"\}/);
    assert.match(prompt, /write `\.relay\/project-setup-run-1\.json` as JSON/);
  });
  it("invites project runs to suggest context lines in their round result", () => {
    const inProject = claudeTaskPrompt(state({
      task_goal: "Ship it",
      project_brief: "Project: Launch",
      round_result_file: ".relay/round-result.json",
    }));
    const outside = claudeTaskPrompt(state({ task_goal: "Ship it", round_result_file: ".relay/round-result.json" }));

    assert.match(inProject, /"contextSuggestions": \[\{"text"/);
    assert.match(inProject, /The owner decides whether to adopt them/);
    assert.doesNotMatch(outside, /contextSuggestions/);
  });
  it("gives a plan draft the project goal and asks for bounded tasks with prerequisites", () => {
    const prompt = claudeTaskPrompt(state({
      task_goal: "Plan launch work",
      project_setup: {
        mode: "plan",
        file: ".relay/project-setup-run-1.json",
        intent: "Focus on launch readiness",
        goal: "Ship pricing",
        candidates: [],
        roles: [],
        openTasks: [{ id: "design", title: "Design pricing" }],
      },
    }));

    assert.match(prompt, /\[Project plan\]/);
    assert.match(prompt, /Project goal: Ship pricing/);
    assert.match(prompt, /The owner's ask: Focus on launch readiness/);
    assert.match(prompt, /"id":"design","title":"Design pricing"/);
    assert.match(prompt, /add prerequisites only where a task needs an earlier result/);
  });
  it("asks for suggested next steps only when a file will be read back, and keeps them private", () => {
    const asked = claudeTaskPrompt(state({ task_goal: "Ship it", next_steps_file: ".relay/next-steps.json" }));
    const plain = claudeTaskPrompt(state({ task_goal: "Ship it" }));
    const intermediate = claudeTaskPrompt(state({ task_goal: "Ship it", workflow_expected_outputs: ["Design"] }));

    assert.match(asked, /\[Next steps\]/);
    assert.match(asked, /write `\.relay\/next-steps\.json` as JSON: \{"nextSteps"/);
    assert.match(asked, /1–3 follow-up requests/);
    assert.match(asked, /Follow-up suggestions are optional/);
    assert.doesNotMatch(asked, /report "done" even if you suggest more work/);
    assert.match(asked, /Never treat optional improvements as unresolved findings/);
    assert.match(asked, /If you stopped before the work was done, suggest the specific requests that would finish it/);
    assert.match(asked, /Never mention Relay control files in your reply/);
    assert.doesNotMatch(plain, /\[Next steps\]/);
    assert.doesNotMatch(intermediate, /\[Next steps\]/);
  });
  it("omits the project section outside a project", () => {
    const prompt = codexTaskPrompt(state({ task_goal: "Fix the build" }));

    assert.doesNotMatch(prompt, /\[Project\]/);
  });
  it("carries a durable delegated work item and its dependencies into prompts", () => {
    const prompt = codexTaskPrompt(state({
      task_goal: "Ship the feature",
      work_item_id: "work_builder",
      delegation_authority: "conductor",
      depends_on_work_item_ids: ["work_plan"],
      assignment_brief: "Implement the API slice.",
    }));

    assert.match(prompt, /\[Delegated work item\]/);
    assert.match(prompt, /work_builder/);
    assert.match(prompt, /collaboration conductor/);
    assert.match(prompt, /work_plan/);
  });
  it("lets an agent choose the smallest useful response and coordinate with teammates", () => {
    const prompt = claudeTaskPrompt(state({
      task_goal: "Improve the release workflow",
      team_phase: "execution",
      prior_agent_bridge: "[Previous from @codex]\nStart with the flaky publish test.",
    }));

    assert.match(prompt, /\[Execution policy\]/);
    assert.match(prompt, /^\[Execution policy\]\nFirst decide whether the user wants an answer, an investigation, or an action/);
    assert.match(prompt, /If the request needs current facts, prior work, or changes, use only the checks and actions needed to resolve it/);
    assert.match(prompt, /Follow the required assignment, verification, and reporting instructions below/);
    assert.match(prompt, /Respond to the prior teammates' work directly/);
  });
  it("applies the reply language to live questions and permission requests", () => {
    const taskState = state({ task_goal: "请先确认要部署到哪个环境。" });
    for (const prompt of [claudeTaskPrompt(taskState), codexTaskPrompt(taskState)]) {
      assert.match(prompt, /latest substantive request for all user-facing prose/);
      assert.match(prompt, /Use that language and script for live tool questions, including headings, option labels, and option descriptions/);
      assert.match(prompt, /any explanation you write in permission requests/);
      assert.match(prompt, /honor the requested script or match the user's Simplified or Traditional script/);
      assert.match(prompt, /Honor explicit output language requests/);
    }
  });
  it("points task work at its durable handoff notes and asks for an update", () => {
    const taskState = state({
      task_goal: "Migrate the billing tables",
      progress_file: "HANDOFF.md",
    });

    const prompt = claudeTaskPrompt(taskState);

    assert.match(prompt, /\[Handoff notes\]\n`HANDOFF\.md` in the workspace/);
    assert.doesNotMatch(prompt, /PROGRESS/);
    assert.match(prompt, /Read the record before continuing or taking over work that depends on earlier progress/);
    assert.match(prompt, /automation runs that depend on previous occurrences/);
    assert.match(prompt, /For substantial work, create the record before implementation if needed/);
    assert.match(prompt, /after each meaningful milestone/);
    assert.match(prompt, /before finishing or handing off/);
    assert.match(prompt, /exact next action/);
  });
  it("asks agents to skip handoff lookup on fresh threads and self-contained questions", () => {
    const taskState = state({
      task_goal: "What is 2 plus 2?",
      progress_file: "HANDOFF.md",
      next_steps_file: ".relay/next-steps.json",
    });

    const prompt = buildClaudeCommand(taskState);

    assert.match(prompt, /reply directly\. Skip progress updates, tool calls, workspace inspection, and handoff lookups for self-contained questions/);
    assert.match(prompt, /Skip the handoff lookup on a fresh thread with no earlier work/);
    assert.match(prompt, /For self-contained questions, answer from the conversation without reading or writing handoff notes/);
    assert.match(prompt, /Skip the file for self-contained questions/);
    assert.doesNotMatch(prompt, /Read it before you start/);
  });
  it("allows success without paperwork while preserving required handoffs on capable servers", () => {
    const prompt = claudeTaskPrompt(state({
      task_goal: "Ship", optional_completion_report: true, work_result_required: true,
      round_result_file: ".relay/result.json", round_result_run_id: "current",
    }));
    assert.match(prompt, /Only produce a report when the task explicitly requests one/);
    assert.match(prompt, /Always record unfinished work, blockers, questions/);
    assert.match(prompt, /Copy "runId" exactly/);
    assert.doesNotMatch(prompt, /Missing required reports|done requires evidence|When you stop, write/);
  });
  it("lets a direct Agent finish with the deliverable and signal only necessary follow-up", () => {
    const prompt = claudeTaskPrompt(state({
      task_goal: "Daily news", optional_completion_report: true, task_decision_only: true,
      work_result_required: true, round_result_file: ".relay/result.json", round_result_run_id: "current",
    }));
    assert.match(prompt, /If complete, deliver the result and end your turn/);
    assert.match(prompt, /Do not write a completion file/);
    assert.match(prompt, /"status": "continue" \| "blocked"/);
    assert.match(prompt, /Only produce a report when the task explicitly requests one/);
    assert.doesNotMatch(prompt, /"status": "done"|Add a "work" field/);
  });
  it("asks a run to state whether the task is finished", () => {
    const roundState = state({
      task_goal: "Migrate the billing tables",
      round_result_file: ".relay/round-result.json",
      round_result_run_id: "run_current",
    });

    const prompt = claudeTaskPrompt(roundState);
    assert.match(prompt, /\[Finishing\]\nWhen you stop, write `\.relay\/round-result\.json`/);
    assert.match(prompt, /"status": "done" \| "continue" \| "blocked"/);
    assert.match(prompt, /"runId": "run_current"/);
    assert.match(prompt, /Copy "runId" exactly/);
    assert.match(prompt, /report "done" even if you suggest more work/);
    // A blocked verdict's question lives in note; options are a closed choice
    // or nothing, so a lone option never stands in for the question.
    assert.match(prompt, /When blocked, put the question for the human in "note"/);
    assert.match(prompt, /offer concrete choices first, including in live tool questions/);
    assert.match(prompt, /Never invent values, consent, or credentials/);
    assert.match(prompt, /2–6 complete, distinct answers/);
    assert.match(prompt, /a single option is dropped/);
    // The verdict file is Relay's control record, not part of the answer:
    // agents otherwise close their reply with "wrote .relay/round-result.json".
    assert.match(prompt, /Do not mention this file, its path, or that you wrote it in your reply/);

    assert.match(buildClaudeCommand(roundState), /\[Finishing\]/);
  });
  it("keeps the work report in the verdict file, out of the reply", () => {
    const workState = state({
      task_goal: "Review the JEV overview",
      work_result_required: true,
      round_result_file: ".relay/round-result.json",
    });

    const prompt = claudeTaskPrompt(workState);
    // "the finishing JSON" alone read as the end of the answer, so agents
    // pasted the raw work object into the reply the user sees.
    assert.match(prompt, /Add a "work" field to the JSON you write to `\.relay\/round-result\.json`, never to your reply/);
    assert.doesNotMatch(prompt, /finishing JSON/);
  });
  for (const names of [[], ['Design "review"']]) {
    it(`shows a complete Workflow report ${names.length ? "with" : "without"} named outputs`, () => {
      const workflowState = {
        round_result_file: ".relay/round-result-current.json",
        round_result_run_id: "run_current",
        workflow_expected_outputs: names,
      };
      const prompt = claudeTaskPrompt(state(workflowState));
      const example = /\[Finishing\][\s\S]*?\n(\{"status":"done"[^\n]*\})\n/.exec(prompt)?.[1];
      assert.ok(example);
      assert.deepEqual(JSON.parse(example), {
        status: "done",
        runId: "run_current",
        work: {
          status: "done",
          evidence: ["<specific check and observed result>"],
          ...(names.length ? { outputs: { 'Design "review"': "<recorded content or artifact reference>" } } : {}),
        },
      });
      assert.match(prompt, /Always record a decision for this step/);
      assert.doesNotMatch(prompt, /Only produce a report when/);
      assert.match(prompt, /Keep working on this step now/);
      assert.match(prompt, /Only if another turn is necessary.*"status":"continue","runId":"run_current"/);
      assert.match(prompt, /Replace the placeholders with your actual evidence/);
      assert.match(prompt, /When blocked, put the question for the human in "note"/);
    });
  }
  it("offers bounded direct delegation through the shared report contract", () => {
    const delegated = state({
      task_goal: "Build sign-in", work_result_required: true,
      round_result_file: ".relay/round-result.json",
      delegation_candidates: [{ agentId: "ben", name: "Ben", role: "tester", roleLevel: "senior" }],
    });
    for (const prompt of [claudeTaskPrompt(delegated), codexTaskPrompt(delegated)]) {
      assert.match(prompt, /\[Direct delegation\]/);
      assert.match(prompt, /"agentId":"ben"/);
      assert.match(prompt, /"roleTitle":"Senior QA Engineer"/);
      assert.match(prompt, /work\.delegation/);
      assert.match(prompt, /Do not start another agent process yourself/);
      assert.match(prompt, /delegates cannot delegate further/);
      assert.match(prompt, /You remain responsible/);
    }
    assert.doesNotMatch(claudeTaskPrompt(state({ task_goal: "Work alone", work_result_required: true })), /\[Direct delegation\]/);
    assert.match(claudeTaskPrompt(state({ task_goal: "Resume", work_result_required: true, delegation_return: "Delegation refused: target unavailable" })), /Delegation refused: target unavailable/);
    assert.match(claudeTaskPrompt(state({ task_goal: "Resume", work_result_required: true, consultation_return: "Consultation [questionId: q_1] answered by ben: 400" })), /Consultation \[questionId: q_1\] answered by ben: 400/);
    assert.match(claudeTaskPrompt(delegated), /toAgentId/);
    assert.match(claudeTaskPrompt(delegated), /inReplyTo/);
  });
  it("tells a lead sent back to repair what it is fixing", () => {
    const repairState = state({
      task_goal: "Ship the migration",
      repair_note: "Reviewer action failed with exit code 3. Fix the cause.",
    });

    const prompt = claudeTaskPrompt(repairState);

    assert.match(
      prompt,
      /\[Repair\]\nReviewer action failed with exit code 3\. Fix the cause\./,
    );
    assert.ok(
      prompt.indexOf("[Repair]") < prompt.indexOf("[User]"),
      "the repair note should precede the user task",
    );
  });
  it("omits the progress prelude when the run keeps no log", () => {
    assert.doesNotMatch(
      claudeTaskPrompt(state({ task_goal: "Fix auth" })),
      /\[Progress log\]/,
    );
  });
  it("omits the role prelude for an agent dispatched without one", () => {
    assert.doesNotMatch(claudeTaskPrompt(state({ task_goal: "Fix auth" })), /\[Role\]/);
  });
  it("omits the workspace prelude when no personal home is set", () => {
    assert.doesNotMatch(claudeTaskPrompt(state({ task_goal: "Fix auth" })), /\[Workspace\]/);
  });
  it("runs agents at the configured workspace root", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "relay-shared-root-"));
    const cwds: Array<string | undefined> = [];
    await withEnvAsync({ ...process.env, RELAY_AGENT_WORKSPACE: workspace }, () =>
      runAgentNode("claude", state({ agent_home_subdir: "agents/agent-YWdlbnRfMQ" }), {
        execStream: async (_command, _args, options) => {
          cwds.push(options?.cwd);
          return { exit_code: 0, stdout: "", stderr: "" };
        },
      }),
    );

    assert.deepEqual(cwds, [workspace]);
  });
  it("uses an explicit thread workspace without mutating process-global configuration", async () => {
    const rootWorkspace = mkdtempSync(join(tmpdir(), "relay-node-root-"));
    const threadWorkspace = join(rootWorkspace, "ses_explicit");
    mkdirSync(threadWorkspace);
    const cwds: Array<string | undefined> = [];

    await withEnvAsync({ ...process.env, RELAY_AGENT_WORKSPACE: rootWorkspace }, () =>
      runAgentNode("codex", state(), {
        workspacePath: threadWorkspace,
        execStream: async (_command, args, options) => {
          cwds.push(options?.cwd);
          assert.equal(process.env.RELAY_AGENT_WORKSPACE, rootWorkspace);
          assert.match(args?.[1] ?? "", new RegExp(threadWorkspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
          return { exit_code: 0, stdout: "", stderr: "" };
        },
      }),
    );

    assert.deepEqual(cwds, [threadWorkspace]);
  });
  it("keeps the head of long agent output in the completed agent log", async () => {
    const head = "HEAD-OF-REPLY-MARKER";
    const stdout = `${head}\n${"x".repeat(20_000)}`;
    const patch = await runAgentNode("claude", state({ task_goal: "Long output" }), {
      execStream: async () => ({ exit_code: 0, stdout, stderr: "" }),
    });

    assert.ok(patch.agent_logs?.[0]?.includes(head));
  });
  it("Claude action prompt carries the task goal", () => {
    const prompt = claudeTaskPrompt(state({ task_goal: "Fix auth" }));

    assert.match(prompt, /Fix auth/);
    assert.doesNotMatch(prompt, /Review feedback to fix:/);
  });

  it("Pi action prompt carries the task goal", () => {
    const prompt = piTaskPrompt(state({ task_goal: "Fix auth" }));

    assert.match(prompt, /Fix auth/);
    assert.doesNotMatch(prompt, /Review feedback to fix:/);
  });

  it("Codex implementation prompt does not require a review verdict", () => {
    const prompt = codexTaskPrompt(state({ task_goal: "Fix auth" }));
    const command = buildCodexCommand(state({ task_goal: "Fix auth" }));

    assert.match(prompt, /Fix auth/);
    assert.doesNotMatch(prompt, /Read docs\/plan\.md/);
    assert.doesNotMatch(prompt, /Implement the requested changes/);
    assert.doesNotMatch(prompt, /run tests/);
    assert.doesNotMatch(prompt, /RELAY_REVIEW_VERDICT/);
    assert.match(command, /codex/);
    assert.match(command, /exec/);
    assert.doesNotMatch(command, /RELAY_REVIEW_VERDICT/);
  });

  it("preserves a review request as the user's goal without imposing a mode", () => {
    const prompt = codexTaskPrompt(state({ task_goal: "Review this branch exactly how I asked" }));
    const command = buildCodexCommand(state({ task_goal: "Review this branch exactly how I asked" }));

    assert.match(prompt, /Review this branch exactly how I asked/);
    assert.match(prompt, /First decide whether the user wants/);
    assert.doesNotMatch(prompt, /RELAY_REVIEW_VERDICT/);
    assert.match(command, /Review this branch exactly how I asked/);
    assert.doesNotMatch(command, /RELAY_REVIEW_VERDICT/);
  });

  it("builds Claude command against the daemon node host workspace when configured", () => {
    withEnv({
      RELAY_AGENT_HOME: "/tmp/relay-agent-home",
      RELAY_AGENT_WORKSPACE: "/tmp/relay-host-workspace",
      RELAY_RUN_AS_CURRENT_USER: "1",
    }, () => {
      const command = buildClaudeCommand(state());

      assert.match(command, /export HOME=\/tmp\/relay-agent-home/);
      assert.doesNotMatch(command, /export (CODEX_HOME|PI_CODING_AGENT_DIR)=/);
      assert.match(command, /cd \/tmp\/relay-host-workspace/);
      assert.match(command, /--add-dir \/tmp\/relay-host-workspace/);
      assert.doesNotMatch(command, /su agent/);
    });
  });
});

describe("agent failure logging", () => {
  it("includes executor spawn errors in Claude agent logs", async () => {
    const patch = await claudeNode(state(), {
      execStream: async () => ({
        exit_code: -1,
        stdout: "",
        stderr: "",
        error_message: "spawn cwd /workspace ENOENT",
      }),
    });

    assert.equal(patch.last_exit_code, -1);
    assert.match(patch.agent_logs?.[0] ?? "", /spawn cwd \/workspace ENOENT/);
  });
});

describe("agent command invocation", () => {
  it("uses Pi JSON mode when pi --help advertises it", () => {
    const temp = mkdtempSync(join(tmpdir(), "relay-pi-invoke-"));
    const workspace = mkdtempSync(join(tmpdir(), "relay-pi-workspace-"));
    writeFakePi(join(temp, "pi"));

    withEnv({
      PATH: `${temp}:${process.env.PATH ?? ""}`,
      RELAY_AGENT_HOME: join(temp, "home"),
      RELAY_AGENT_WORKSPACE: workspace,
      RELAY_RUN_AS_CURRENT_USER: "1",
      PI_HELP_TEXT: "Options:\n  --mode <mode> Output mode: text or json\n  --print, -p  Non-interactive mode",
    }, () => {
      const result = runShellCommand(buildPiCommand(state()), process.env);

      assert.equal(result.exit_code, 0, result.stderr || result.error_message);
      assert.equal(result.stdout, "json\n");
    });
  });

  it("falls back to Pi -p when pi --help does not advertise JSON or streaming print", () => {
    const temp = mkdtempSync(join(tmpdir(), "relay-pi-invoke-"));
    const workspace = mkdtempSync(join(tmpdir(), "relay-pi-workspace-"));
    writeFakePi(join(temp, "pi"));

    withEnv({
      PATH: `${temp}:${process.env.PATH ?? ""}`,
      RELAY_AGENT_HOME: join(temp, "home"),
      RELAY_AGENT_WORKSPACE: workspace,
      RELAY_RUN_AS_CURRENT_USER: "1",
      PI_HELP_TEXT: "Options:\n  --print, -p  Non-interactive mode",
    }, () => {
      const result = runShellCommand(buildPiCommand(state()), process.env);

      assert.equal(result.exit_code, 0, result.stderr || result.error_message);
      assert.equal(result.stdout, "print\n");
    });
  });

  it("uses Pi -P when pi --help advertises streaming print but not JSON mode", () => {
    const temp = mkdtempSync(join(tmpdir(), "relay-pi-invoke-"));
    const workspace = mkdtempSync(join(tmpdir(), "relay-pi-workspace-"));
    writeFakePi(join(temp, "pi"));

    withEnv({
      PATH: `${temp}:${process.env.PATH ?? ""}`,
      RELAY_AGENT_HOME: join(temp, "home"),
      RELAY_AGENT_WORKSPACE: workspace,
      RELAY_RUN_AS_CURRENT_USER: "1",
      PI_HELP_TEXT: "Options:\n  --print-streaming, -P  Stream print output",
    }, () => {
      const result = runShellCommand(buildPiCommand(state()), process.env);

      assert.equal(result.exit_code, 0, result.stderr || result.error_message);
      assert.equal(result.stdout, "streaming\n");
    });
  });

  it("invokes Codex exec with JSON output inside the configured agent home and workspace", () => {
    const temp = mkdtempSync(join(tmpdir(), "relay-codex-invoke-"));
    const fakeCodex = join(temp, "codex");
    const workspace = mkdtempSync(join(tmpdir(), "relay-codex-workspace-"));
    const argsPath = join(temp, "codex-args.txt");
    const homePath = join(temp, "codex-home.txt");
    writeFileSync(fakeCodex, [
      "#!/bin/sh",
      "printf '%s\\n' \"${CODEX_HOME:-$HOME/.codex}\" > \"$CODEX_HOME_OUT\"",
      "printf '%s\\n' \"$@\" > \"$CODEX_ARGS_OUT\"",
      "printf '%s\\n' '{\"type\":\"turn.completed\"}'",
    ].join("\n"));
    chmodSync(fakeCodex, 0o755);

    withEnv({
      PATH: `${temp}:${process.env.PATH ?? ""}`,
      RELAY_AGENT_HOME: join(temp, "home"),
      RELAY_AGENT_WORKSPACE: workspace,
      RELAY_RUN_AS_CURRENT_USER: "1",
      CODEX_ARGS_OUT: argsPath,
      CODEX_HOME_OUT: homePath,
    }, () => {
      const result = runShellCommand(buildCodexCommand(state({ task_goal: "Implement invocation fix" })), process.env);
      const args = readFileSync(argsPath, "utf8").split(/\n/).filter(Boolean);

      assert.equal(result.exit_code, 0, result.stderr || result.error_message);
      assert.equal(readFileSync(homePath, "utf8").trim(), join(temp, "home", ".codex"));
      assert.ok(args.includes("exec"));
      assert.ok(args.includes("--json"));
      assert.ok(args.includes("--skip-git-repo-check"));
      assert.ok(!args.includes("--dangerously-bypass-approvals-and-sandbox"));
      assert.ok(!args.some((arg) => arg.startsWith("features.multi_agent=")));
      assert.ok(!args.some((arg) => arg.startsWith("features.multi_agent_v2=")));
      assert.equal(args[args.indexOf("-C") + 1], workspace);
      assert.ok(args.indexOf("exec") > args.indexOf(workspace));
      assert.ok(args.indexOf("--json") > args.indexOf("exec"));
      assert.match(args.at(-1) ?? "", /Implement invocation fix/);
    });
  });
});

describe("agent stream rendering", () => {
  it("drops oversized lines through newline and recovers in the same chunk", () => {
    const limit = 4 * 1024 * 1024;
    const full = "a".repeat(limit);
    const lines = new JsonLineRenderer(line => String(line.length));
    assert.equal(lines.feed(full + "\n"), String(limit));
    assert.equal(lines.feed(full), "");
    assert.equal(lines.feed("b"), "");
    assert.equal(lines.feed("tail\nvalid\n"), "5");
    assert.equal(lines.feed(full + "c\nnext\n"), "4");
    const stderr = new StderrLineRenderer();
    stderr.feed(full + "x");
    const output = stderr.feed("tail\nwarning\n");
    assert.ok(output.length < 100 && output.includes("warning") && !output.includes("tail"));
  });

  it("counts Codex cache writes from app-server turn events", () => {
    const usage = extractTokenUsageFromJsonl(JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 120, cached_input_tokens: 20, cache_write_input_tokens: 7, output_tokens: 30 },
    }), "codex");
    assert.deepEqual(usage, {
      source: "codex", input: 100, output: 30, cacheRead: 20, cacheWrite: 7, cache: 27, total: 157,
    });
  });

  it("renders Claude stream-json text without raw JSON", () => {
    const renderer = new ClaudeStreamRenderer();
    const output = renderer.feed(
      [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            delta: { type: "text_delta", text: "Implemented auth." },
          },
        }),
        JSON.stringify({ type: "result", is_error: false }),
      ].join("\n") + "\n",
    );

    assert.match(output, /● Implemented auth\./);
    assert.match(output, /Claude finished/);
    assert.doesNotMatch(output, /\{"type":"stream_event"/);
  });

  it("renders Claude assistant stream-json messages without raw JSON", () => {
    const renderer = new ClaudeStreamRenderer();
    const output = renderer.feed(
      [
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "text", text: "Implemented the requested daemon fix." },
            ],
          },
        }),
        JSON.stringify({ type: "result", is_error: false }),
      ].join("\n") + "\n",
    );

    assert.match(output, /● Implemented the requested daemon fix\./);
    assert.match(output, /Claude finished/);
    assert.doesNotMatch(output, /\{"type":"assistant"/);
  });

  it("renders Codex json events without raw JSON", () => {
    const renderer = new CodexStreamRenderer();
    const output = renderer.feed(
      [
        JSON.stringify({ type: "turn.started" }),
        codexStdout("Looks good."),
        JSON.stringify({ type: "turn.completed" }),
      ].join("\n") + "\n",
    );

    assert.match(output, /Codex started/);
    assert.match(output, /● Looks good/);
    assert.match(output, /Codex finished/);
    assert.doesNotMatch(output, /\{"type":"item.completed"/);
  });

  it("renders Codex assistant message content from newer JSON event shapes", () => {
    const renderer = new CodexStreamRenderer();
    const output = renderer.feed(
      JSON.stringify({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "New Codex response shape." }],
      }) + "\n",
    );

    assert.match(output, /● New Codex response shape\./);
    assert.doesNotMatch(output, /\{"type":"message"/);
  });

  it("buffers partial JSON lines before rendering", () => {
    const renderer = new JsonLineRenderer(formatCodexJsonLine);
    const line = codexStdout("Buffered review.");

    assert.equal(renderer.feed(line.slice(0, 12)), "");
    const output = renderer.feed(`${line.slice(12)}\n`);

    assert.match(output, /Buffered review\./);
    assert.doesNotMatch(output, /\{"type":"item.completed"/);
  });

  it("renders Pi plain text chunks with a block marker and indented continuation", () => {
    const renderer = new PlainTextStreamRenderer("Pi", "");
    const output = renderer.feed("First chunk") + renderer.feed(" continues\nNext line\n");

    assert.match(output, /● First chunk continues/);
    assert.match(output, /\n {2}Next line/);
  });

  it("renders Pi JSON assistant message events without raw JSON", () => {
    const line = JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Hi from Pi JSON." }],
      },
    });

    const output = formatPiJsonLine(line);

    assert.match(output, /Hi from Pi JSON\./);
    assert.doesNotMatch(output, /"type":"message"/);
  });

  it("renders Pi JSON streaming text deltas without empty terminal warnings", () => {
    const renderer = new PiStreamRenderer();
    const output = [
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "message_update",
        message: { role: "assistant", content: [] },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hi " },
      },
      {
        type: "message_update",
        message: { role: "assistant", content: [] },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "from Pi JSON." },
      },
      { type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } },
      { type: "turn_end", message: { role: "assistant", content: [], stopReason: "stop" }, toolResults: [] },
    ].map((event) => renderer.feed(`${JSON.stringify(event)}\n`)).join("");

    assert.match(output, /Hi from Pi JSON\./);
    assert.doesNotMatch(output, /no assistant text/i);
    assert.doesNotMatch(output, /"type":"message_update"/);
  });

  it("names a Codex API error instead of printing its JSON envelope", () => {
    const envelope = JSON.stringify({
      type: "error",
      status: 400,
      error: { type: "invalid_request_error", message: "The 'gpt-5.1-codex' model is not supported." },
    });
    const renderer = new CodexStreamRenderer();
    const output = [
      { type: "error", message: envelope },
      { type: "turn.failed", error: { message: envelope } },
    ].map((event) => renderer.feed(`${JSON.stringify(event)}\n`)).join("");

    assert.equal((output.match(/The 'gpt-5\.1-codex' model is not supported\./g) ?? []).length, 2);
    assert.doesNotMatch(output, /invalid_request_error|"type"/);
  });

  it("streams Pi deltas whose message_update omits the message snapshot", () => {
    // The BoxLite guest's Pi prints every `message_update` with the assistant
    // event and usage only; the reply must still stream, once, never as JSON.
    const renderer = new PiStreamRenderer();
    const update = (assistantMessageEvent: Record<string, unknown>) =>
      ({ type: "message_update", usage: { input: 0, output: 0, totalTokens: 3304 }, assistantMessageEvent });
    const thinking = { type: "thinking", thinking: "Checking the workspace." };
    const toolCall = { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } };
    const message = { role: "assistant", content: [thinking, toolCall, { type: "text", text: "Hi from Pi." }], stopReason: "stop" };
    const frames = [
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      update({ type: "thinking_delta", contentIndex: 0, delta: thinking.thinking }),
      update({ type: "toolcall_end", contentIndex: 1, toolCall }),
      update({ type: "text_delta", contentIndex: 2, delta: "Hi " }),
      update({ type: "text_delta", contentIndex: 2, delta: "from Pi." }),
      update({ type: "text_end", contentIndex: 2, content: "Hi from Pi." }),
      { type: "message_end", message },
      { type: "turn_end", message },
    ];
    const chunks = frames.map((event) => renderer.feed(`${JSON.stringify(event)}\n`));

    assert.match(chunks.slice(0, 6).join(""), /Hi from Pi\./, "the reply streams before message_end");
    assert.equal((chunks.join("").match(/Hi from Pi\./g) ?? []).length, 1);
    assert.doesNotMatch(chunks.join(""), /"type"|message_update|toolcall_end/);
  });

  it("does not replay Pi final message content after streaming deltas", () => {
    const renderer = new PiStreamRenderer();
    const output = [
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "message_update",
        message: { role: "assistant", content: [] },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hi " },
      },
      {
        type: "message_update",
        message: { role: "assistant", content: [] },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "from Pi JSON." },
      },
      {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "Hi from Pi JSON." }], stopReason: "stop" },
      },
      {
        type: "turn_end",
        message: { role: "assistant", content: [{ type: "text", text: "Hi from Pi JSON." }], stopReason: "stop" },
      },
    ].map((event) => renderer.feed(`${JSON.stringify(event)}\n`)).join("");

    assert.equal((output.match(/Hi from Pi JSON\./g) ?? []).length, 1);
  });

  it("does not replay Pi text_end content after streaming deltas", () => {
    const renderer = new PiStreamRenderer();
    const output = [
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "message_update",
        message: { role: "assistant", content: [] },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hi from Pi JSON." },
      },
      {
        type: "message_update",
        message: { role: "assistant", content: [{ type: "text", text: "Hi from Pi JSON." }] },
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Hi from Pi JSON." },
      },
      {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "Hi from Pi JSON." }], stopReason: "stop" },
      },
      {
        type: "turn_end",
        message: { role: "assistant", content: [{ type: "text", text: "Hi from Pi JSON." }], stopReason: "stop" },
      },
    ].map((event) => renderer.feed(`${JSON.stringify(event)}\n`)).join("");

    assert.equal((output.match(/Hi from Pi JSON\./g) ?? []).length, 1);
  });

  it("renders Pi text_end content when no deltas streamed", () => {
    const renderer = new PiStreamRenderer();
    const output = [
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "message_update",
        message: { role: "assistant", content: [{ type: "text", text: "Hi from Pi JSON." }] },
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Hi from Pi JSON." },
      },
      {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "Hi from Pi JSON." }], stopReason: "stop" },
      },
    ].map((event) => renderer.feed(`${JSON.stringify(event)}\n`)).join("");

    assert.equal((output.match(/Hi from Pi JSON\./g) ?? []).length, 1);
  });

  it("ignores Pi JSON empty assistant lifecycle events", () => {
    const output = formatPiJsonLine(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "stop" },
    }));

    assert.equal(output, "");
  });

  it("ignores repeated Pi empty assistant lifecycle events", () => {
    const renderer = new PiStreamRenderer();
    const output = [
      { type: "turn_start" },
      { type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } },
      { type: "turn_end", message: { role: "assistant", content: [], stopReason: "stop" }, toolResults: [] },
    ].map((event) => renderer.feed(`${JSON.stringify(event)}\n`)).join("");

    assert.equal(output, "");
  });

  it("renders Pi JSON assistant errors as visible status", () => {
    const output = formatPiJsonLine(JSON.stringify({
      type: "turn_end",
      message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." },
    }));

    assert.match(output, /Pi error: Connection error\./);
  });

  it("filters the Claude claude.ai connectors notice from stderr", () => {
    const renderer = new StderrLineRenderer();
    const output = renderer.feed(
      "⚠ claude.ai connectors are disabled because ANTHROPIC_API_KEY or another auth source is set and takes precedence over your claude.ai login · Unset it to load your organization's connectors\n",
    );

    assert.equal(output, "");
  });

  it("filters the Claude claude.ai connectors notice from stdout text lines", () => {
    const renderer = new ClaudeStreamRenderer();
    const output = renderer.feed(
      "⚠ claude.ai connectors are disabled because ANTHROPIC_API_KEY or another auth source is set\n",
    );

    assert.equal(output, "");
  });

  it("runs every approval-gated agent without an interactive prompt", () => {
    withEnv({ ...process.env, RELAY_RUN_AS_CURRENT_USER: "0" }, () => {
      // Guest runs are headless: each approval gate must be disabled.
      const taskState = state({ task_goal: "Do the thing" });

      assert.match(buildClaudeCommand(taskState), /--permission-mode bypassPermissions/);
      assert.match(buildCodexCommand(taskState), /--dangerously-bypass-approvals-and-sandbox/);
    });
  });

  it("filters noisy seccomp stderr warnings", () => {
    const renderer = new StderrLineRenderer();
    const output = renderer.feed(
      "2026-06-03T14:06:38.981712Z  WARN libcontainer::process::init::process: seccomp not available, unable to set seccomp privileges!\n",
    );

    assert.equal(output, "");
  });

  it("filters Codex stdin notice from stderr", () => {
    const renderer = new StderrLineRenderer();
    const output = [
      "Reading additional input from stdin.\n",
      "Reading additional input from stdin...\n",
      "Reading additional input from stdin…\n",
    ].map((line) => renderer.feed(line)).join("");

    assert.equal(output, "");
  });

  it("filters an incompatible Codex models-cache warning", () => {
    const renderer = new StderrLineRenderer();
    assert.equal(
      renderer.feed("2026-08-11T17:33:20.820404Z ERROR codex_models_manager::cache: failed to load models cache: missing field `base_instructions` at line 94 column 5\n"),
      "",
    );
  });

  it("filters the harmless Codex v1 router fallback when v2 handles collaboration", () => {
    const renderer = new StderrLineRenderer();
    assert.equal(
      renderer.feed("2026-07-12T05:08:48Z ERROR codex_core::tools::router: error=unsupported call: multi_agent_v1__spawn_agent\n"),
      "",
    );
  });
});

describe("execution cancellation", () => {
  it("kills shell child processes when local process execution is cancelled", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "relay-process-cancel-"));
    const marker = join(workspace, "survived.txt");
    const release = join(workspace, "release.txt");
    const controller = new AbortController();
    const pending = localProcessExecStream("bash", [
      "-c",
      `(while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.05; done; printf survived > ${JSON.stringify(marker)}) & wait`,
    ], {
      cwd: workspace,
      signal: controller.signal,
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort("stop test process");
    const result = await pending;
    writeFileSync(release, "go");
    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.notEqual(result.exit_code, 0);
    assert.equal(existsSync(marker), false);
  });

  it("kills the active BoxLite execution when aborted", async () => {
    const controller = new AbortController();
    let killed = false;
    let confirmExit!: (result: { exitCode: number }) => void;
    const exit = new Promise<{ exitCode: number }>(resolve => { confirmExit = resolve; });
    const execution = {
      stdout: async () => ({
        next: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return null;
        },
      }),
      stderr: async () => ({
        next: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return null;
        },
      }),
      wait: async () => exit,
      kill: async () => {
        killed = true;
        confirmExit({ exitCode: 143 });
      },
    };

    setTimeout(() => controller.abort(), 1);
    const result = await collectExecution(execution, false, undefined, undefined, undefined, controller.signal);

    assert.equal(killed, true);
    assert.equal(result.error_message, "Execution cancelled.");
  });

  it("closes BoxLite stdin before collecting output", async () => {
    const events: string[] = [];
    const execution = {
      stdin: async () => ({
        close: async () => {
          events.push("stdin closed");
        },
      }),
      stdout: async () => ({
        next: async () => {
          events.push("stdout read");
          return null;
        },
      }),
      stderr: async () => ({
        next: async () => {
          events.push("stderr read");
          return null;
        },
      }),
      wait: async () => ({ exitCode: 0 }),
    };

    const result = await collectExecution(execution);

    assert.equal(result.exit_code, 0);
    assert.equal(events[0], "stdin closed");
    assert.ok(events.includes("stdout read"));
    assert.ok(events.includes("stderr read"));
  });
});

describe("devbox OCI preparation", () => {
  it("builds and exports the devbox when the local Docker image is missing", () => {
    const temp = mkdtempSync(join(tmpdir(), "relay-devbox-"));
    const dockerfile = join(temp, "dockerfile");
    const ociLayoutDir = join(temp, "oci");
    const calls: string[] = [];
    let imageExists = false;

    writeFileSync(dockerfile, "FROM scratch\n");
    const runCommand = ((command: string, args: string[]) => {
      calls.push([command, ...args].join(" "));
      if (command === "docker" && args[0] === "image" && args[1] === "inspect" && args.includes("--format")) {
        return { status: imageExists ? 0 : 1, stdout: imageExists ? "sha256:test\n" : "", stderr: "" };
      }
      if (command === "docker" && args[0] === "image" && args[1] === "inspect") {
        return { status: imageExists ? 0 : 1, stdout: "", stderr: "" };
      }
      if (command === "make" && args[0] === "devbox-oci") {
        imageExists = true;
        return { status: 0, stdout: "", stderr: "" };
      }
      if (command === "sh") {
        writeFileSync(join(ociLayoutDir, "oci-layout"), "{}\n");
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "unexpected command" };
    }) as any;

    assert.equal(ensureLocalDevboxOci(undefined, { dockerfile, ociLayoutDir, runCommand }), ociLayoutDir);
    assert.equal(calls.includes("make devbox-oci"), true);
    assert.equal(existsSync(join(ociLayoutDir, ".docker-image-id")), true);
  });

  it("reports a build failure when the missing Docker image cannot be created", () => {
    const temp = mkdtempSync(join(tmpdir(), "relay-devbox-"));
    const dockerfile = join(temp, "dockerfile");
    const ociLayoutDir = join(temp, "oci");
    writeFileSync(dockerfile, "FROM scratch\n");

    const runCommand = ((command: string, args: string[]) => {
      if (command === "docker" && args[0] === "image" && args[1] === "inspect") {
        return { status: 1, stdout: "", stderr: "" };
      }
      if (command === "make" && args[0] === "devbox-oci") {
        return { status: 2, stdout: "", stderr: "build failed" };
      }
      return { status: 1, stdout: "", stderr: "unexpected command" };
    }) as any;

    assert.throws(
      () => ensureLocalDevboxOci(undefined, { dockerfile, ociLayoutDir, runCommand }),
      /Failed to build local devbox image/,
    );
  });
});

describe("execution manager boundary", () => {
  it("recreates a stale BoxLite sandbox through the execution boundary", async () => {
    const manager = new BoxLiteExecutionManager();
    const box = { id: "box" };
    const calls: string[] = [];
    const runtime = {
      getOrCreate: async () => {
        calls.push("getOrCreate");
        if (!calls.includes("remove")) throw new Error("box with name relay already exists");
        return { box };
      },
      remove: async (name: string, force: boolean) => {
        calls.push("remove");
        assert.equal(name, "relay");
        assert.equal(force, true);
      },
    };

    const sandbox = await manager.createSandbox(runtime, {
      rootfsPath: "/tmp/rootfs",
      boxName: "relay",
      volumes: [],
      env: [],
      workingDir: "/workspace",
      autoRemove: true,
    });

    assert.equal(sandbox.name, "relay");
    assert.equal(sandbox.raw, box);
    assert.deepEqual(calls, ["getOrCreate", "remove", "getOrCreate"]);
  });

  it("runs agent readiness through the execution manager", async () => {
    resetAgentReadiness();
    /* Preflight injects the running agent's provider credentials, resolved
       from `process.env` at call time — so this test's `env:{}` assertions
       only hold on a machine with no provider keys exported. Developers have
       them; CI does not, which made this pass locally for whoever had a clean
       shell and fail for everyone else with a diff full of their real API key.
       Clear the whole credential set for the duration instead of asserting
       around whatever happens to be set. */
    const hostCredentials = new Map<string, string | undefined>();
    for (const name of allAgentCredentialEnvNames()) {
      hostCredentials.set(name, process.env[name]);
      delete process.env[name];
    }
    try {
      await withEnvAsync({ ...process.env, RELAY_RUN_AS_CURRENT_USER: "0" },
        runsAgentReadinessThroughTheExecutionManager);
    } finally {
      for (const [name, value] of hostCredentials) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  async function runsAgentReadinessThroughTheExecutionManager(): Promise<void> {
    const calls: string[] = [];
    const manager: ExecutionManager = {
      ensureImage: () => "/tmp/rootfs",
      createSandbox: async () => ({ name: "relay", raw: {} }),
      setActiveSandbox: () => undefined,
      stopActiveSandbox: async () => undefined,
      removeSandbox: async () => undefined,
      prepareWorkspace: async () => [501, 20],
      prepareAgentAuth: async (agents) => {
        calls.push(`auth:${[...agents].join(",")}`);
      },
      prepareAgentSkills: async () => {
        calls.push("skills");
      },
      execStream: async () => ({ exit_code: 0, stdout: "", stderr: "" }),
      runShell: async (command, _signal, env) => {
        calls.push(`shell:${command}`);
        calls.push(`env:${JSON.stringify(env ?? {})}`);
        return { exit_code: 0, stdout: "ok\n", stderr: "" };
      },
    };

    await ensureAgentReady("codex", undefined, undefined, manager);
    await ensureAgentReady("codex", undefined, undefined, manager);

    // Every agent gets shared skills installed after auth, before preflight.
    assert.equal(calls[0], "auth:codex");
    assert.equal(calls[1], "skills");
    assert.match(calls[2] ?? "", /^shell:su agent .*codex login status/);
    assert.equal(calls[3], "env:{}");
    assert.equal(calls.length, 4);

    resetAgentReadiness();
    calls.length = 0;
    await ensureAgentReady("opencode", undefined, undefined, manager);
    assert.equal(calls[0], "skills");
    assert.match(calls[1] ?? "", /opencode --version/);
    assert.equal(calls.length, 3);

    resetAgentReadiness();
    calls.length = 0;
    await ensureAgentReady("claude", undefined, undefined, manager);

    // Claude needs no guest auth but still gets the shared skills before preflight.
    assert.equal(calls[0], "skills");
    assert.match(calls[1] ?? "", /^shell:su agent .*claude auth status/);
    assert.doesNotMatch(calls[1] ?? "", /ANTHROPIC_API_KEY=.*secret/);
    assert.equal(calls.length, 3);
  }
});

describe("Pi provider config", () => {
  it("generates Pi provider config from OpenAI-compatible env", () => {
    withEnv(
      {
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: "https://api.example.com/v1",
        OPENAI_MODEL: "test-model",
      },
      () => {
        const auth = JSON.parse(guestPiAuthJson());
        const models = JSON.parse(guestPiModelsJson());
        const command = buildPiCommand(state());
        const preflight = buildPiPreflightCommand();

        assert.ok("openai" in auth);
        const provider = models.providers.openai;
        assert.equal(provider.baseUrl, "https://api.example.com/v1");
        assert.equal(provider.apiKey, "$PI_API_KEY");
        assert.equal(provider.api, "openai-completions");
        assert.equal(provider.authHeader, true);
        assert.equal(provider.compat.maxTokensField, "max_tokens");
        assert.equal(provider.compat.supportsDeveloperRole, false);
        assert.equal(provider.compat.supportsStore, false);
        assert.equal(provider.models[0].id, "test-model");
        assert.match(command, /PI_CODING_AGENT_DIR=\/home\/agent\/.pi\/agent/);
        assert.match(command, /--provider openai/);
        assert.match(command, /--model test-model/);
        assert.match(command, /--mode json/);
        assert.match(command, /--print-streaming/);
        assert.match(command, / -P /);
        assert.match(command, / -p /);
        assert.match(command, /elif pi --help/);
        assert.match(preflight, /pi --list-models/);
        assert.match(preflight, /openai test-model/);
        // A missing pi must reach bash's 127, and no step may run after a failure.
        assert.doesNotMatch(preflight, /command -v pi/);
        assert.match(preflight, /pi --version && \{ model_output=/);
      },
    );
  });

  it("uses Anthropic-compatible Pi config for MiniMax-compatible OpenAI env", () => {
    withEnv(
      {
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: "https://api.minimaxi.com/v1",
        OPENAI_MODEL: "MiniMax-M2.7",
      },
      () => {
        const auth = JSON.parse(guestPiAuthJson());
        const models = JSON.parse(guestPiModelsJson());
        const command = buildPiCommand(state());
        const preflight = buildPiPreflightCommand();

        assert.equal(auth["minimax-cn"].key, "test-key");
        const provider = models.providers["minimax-cn"];
        assert.equal(provider.baseUrl, "https://api.minimaxi.com/anthropic");
        assert.equal(provider.api, "anthropic-messages");
        assert.equal(provider.apiKey, "$PI_API_KEY");
        assert.equal(provider.models[0].id, "MiniMax-M2.7");
        assert.match(command, /--provider minimax-cn/);
        assert.match(command, /--model MiniMax-M2\.7/);
        assert.match(preflight, /pi --list-models/);
        assert.match(preflight, /minimax-cn MiniMax-M2\.7/);
      },
    );
  });

  it("still allows explicit native MiniMax Pi provider config", () => {
    withEnv(
      {
        PI_API_KEY: "test-key",
        PI_PROVIDER: "minimax-cn",
        PI_MODEL: "MiniMax-M2.7",
      },
      () => {
        const auth = JSON.parse(guestPiAuthJson());
        const models = JSON.parse(guestPiModelsJson());
        const command = buildPiCommand(state());

        assert.equal(auth["minimax-cn"].key, "test-key");
        assert.deepEqual(models, { providers: {} });
        assert.match(command, /--provider minimax-cn/);
        assert.match(command, /--model MiniMax-M2\.7/);
      },
    );
  });

  it("PI env overrides OpenAI env", () => {
    withEnv(
      {
        OPENAI_API_KEY: "openai-key",
        OPENAI_BASE_URL: "https://api.openai-compatible.com/v1",
        OPENAI_MODEL: "openai-model",
        PI_API_KEY: "pi-key",
        PI_BASE_URL: "https://pi.example.com/v1",
        PI_MODEL: "pi-model",
      },
      () => {
        const auth = JSON.parse(guestPiAuthJson());
        const provider = JSON.parse(guestPiModelsJson()).providers.openai;

        assert.equal(auth.openai.key, "pi-key");
        assert.equal(provider.baseUrl, "https://pi.example.com/v1");
        assert.equal(provider.models[0].id, "pi-model");
      },
    );
  });

  it("generates Anthropic-compatible Pi provider config", () => {
    withEnv(
      {
        PI_API_KEY: "pi-key",
        PI_BASE_URL: "https://api.example.com/anthropic",
        PI_MODEL: "claude-compatible",
        PI_PROVIDER: "anthropic",
      },
      () => {
        const auth = JSON.parse(guestPiAuthJson());
        const provider = JSON.parse(guestPiModelsJson()).providers.anthropic;
        const command = buildPiCommand(state());

        assert.equal(auth.anthropic.key, "pi-key");
        assert.equal(provider.api, "anthropic-messages");
        assert.equal(provider.baseUrl, "https://api.example.com/anthropic");
        assert.equal("authHeader" in provider, false);
        assert.match(command, /--provider anthropic/);
        assert.match(command, /--model claude-compatible/);
      },
    );
  });

  it("uses Anthropic fallback credentials when Pi selects the Anthropic provider", () => {
    withEnv(
      {
        ANTHROPIC_API_KEY: "anthropic-key",
        OPENAI_API_KEY: "openai-key",
      },
      () => {
        const auth = JSON.parse(guestPiAuthJson());
        const piEnv = agentCredentialEnv("pi");

        assert.equal(auth.anthropic.key, "anthropic-key");
        assert.ok(piEnv.some(([key, value]) => key === "PI_API_KEY" && value === "anthropic-key"));
      },
    );
  });

  it("derives guest Pi API key from OpenAI key", () => {
    withEnv(
      {
        OPENAI_API_KEY: "openai-key",
        OPENAI_BASE_URL: "https://api.example.com/v1",
        OPENAI_MODEL: "test-model",
      },
      () => {
        const piEnv = agentCredentialEnv("pi");
        assert.ok(piEnv.some(([key, value]) => key === "PI_API_KEY" && value === "openai-key"));
      },
    );
  });

  it("normalizes common LLM env aliases for agent credentials", () => {
    withEnv(
      {
        LLM_API_KEY: "llm-key",
        LLM_BASE_URL: "https://llm.example.com/v1",
        LLM_MODEL: "llm-model",
        CLAUDE_API_KEY: "claude-key",
        CLAUDE_MODEL: "claude-model",
      },
      () => {
        const codexEnv = agentCredentialEnv("codex");
        const claudeEnv = agentCredentialEnv("claude");
        const codexConfig = guestCodexConfigToml();
        const codexCommand = buildCodexCommand(state());
        const claudeCommand = buildClaudeCommand(state());

        assert.ok(codexEnv.some(([key, value]) => key === "OPENAI_API_KEY" && value === "llm-key"));
        assert.ok(codexEnv.some(([key, value]) => key === "CODEX_API_KEY" && value === "llm-key"));
        assert.ok(claudeEnv.some(([key, value]) => key === "ANTHROPIC_API_KEY" && value === "claude-key"));
        assert.match(codexConfig, /https:\/\/llm\.example\.com\/v1/);
        assert.match(codexConfig, /llm-model/);
        assert.match(codexConfig, /\[features\][\s\S]*multi_agent = true/);
        assert.doesNotMatch(codexConfig, /multi_agent_v2/);
        assert.doesNotMatch(codexCommand, /features\.multi_agent_v2=/);
        assert.match(codexCommand, /-m llm-model/);
        assert.match(claudeCommand, /--model claude-model/);
      },
    );
  });

  it("accepts Codex API-key readiness without requiring an interactive login", () => {
    const home = mkdtempSync(join(tmpdir(), "relay-codex-api-ready-"));
    const cli = join(home, "codex");
    writeFileSync(cli, '#!/bin/sh\n[ "$1" = "--version" ]\n');
    chmodSync(cli, 0o755);
    withEnv({ PATH: `${home}:${process.env.PATH}`, RELAY_RUN_AS_CURRENT_USER: "1", RELAY_AGENT_HOME: home, RELAY_AGENT_WORKSPACE: home, OPENAI_API_KEY: "test-key" }, () => {
      const result = runShellCommand(getAgent("codex").preflight.command());
      assert.equal(result.exit_code, 0, result.stderr);
    });
  });

  it("keeps the native Codex provider when no custom endpoint is configured", () => {
    withEnv({ OPENAI_API_KEY: "test-key" }, () => {
      assert.doesNotMatch(buildCodexCommand(state()), /model_provider=/);
      assert.doesNotMatch(guestCodexConfigToml(), /dashscope/);
    });
  });

  it("fully defines the dashscope provider so codex config loading does not fail", () => {
    withEnv(
      {
        OPENAI_API_KEY: "llm-key",
        OPENAI_BASE_URL: "https://llm.example.com/v1",
        OPENAI_MODEL: "llm-model",
      },
      () => {
        const codexConfig = guestCodexConfigToml();
        const codexCommand = buildCodexCommand(state());

        assert.match(codexConfig, /\[model_providers\.dashscope\]/);
        assert.match(codexConfig, /name = "DashScope"/);
        assert.match(codexCommand, /model_providers\.dashscope\.name="DashScope"/);
        assert.match(codexCommand, /model_providers\.dashscope\.env_key="OPENAI_API_KEY"/);
        assert.match(codexCommand, /model_providers\.dashscope\.requires_openai_auth=false/);
      },
    );
  });

  it("uses RELAY_WORKSPACE for the host workspace path", () => {
    const temp = mkdtempSync(join(tmpdir(), "relay-workspace-"));
    const explicit = mkdtempSync(join(tmpdir(), "relay-explicit-workspace-"));
    const makeWorkspace = mkdtempSync(join(tmpdir(), "relay-make-workspace-"));

    withEnv({ RELAY_WORKSPACE: temp }, () => {
      assert.equal(hostWorkspacePath(), temp);
      assert.equal(hostWorkspacePath(explicit), explicit);
    });
    withEnv({ WORKSPACE: makeWorkspace }, () => {
      assert.equal(hostWorkspacePath(), makeWorkspace);
    });
    withEnv({ RELAY_WORKSPACE: temp, WORKSPACE: makeWorkspace }, () => {
      assert.equal(hostWorkspacePath(), temp);
    });
  });
});

describe("credential scoping", () => {
  const allProviderEnv = {
    ANTHROPIC_API_KEY: "anthropic-secret",
    OPENAI_API_KEY: "openai-secret",
    PI_API_KEY: "pi-secret",
    KIMI_API_KEY: "kimi-secret",
    MOONSHOT_API_KEY: "moonshot-secret",
  };

  it("keeps API keys out of the sandbox (VM-lifetime) env", () => {
    withEnv(allProviderEnv, () => {
      const guestEnv = guestAgentEnv();
      const keys = guestEnv.map(([key]) => key);
      for (const secretKey of Object.keys(allProviderEnv)) {
        assert.ok(!keys.includes(secretKey), `${secretKey} must not be baked into the sandbox env`);
      }
      const serialized = JSON.stringify(guestEnv);
      for (const secret of Object.values(allProviderEnv)) {
        assert.ok(!serialized.includes(secret), `secret ${secret} leaked into the sandbox env`);
      }
    });
  });

  it("keeps provider credentials out of shell command arguments", () => {
    withEnv(allProviderEnv, () => {
      const claudeCommand = buildClaudeCommand(state());
      const codexCommand = buildCodexCommand(state());
      const openCodeCommand = buildOpenCodeCommand(state());
      const piCommand = buildPiCommand(state());
      for (const command of [claudeCommand, codexCommand, piCommand, openCodeCommand]) {
        for (const secret of Object.values(allProviderEnv)) {
          assert.ok(!command.includes(secret), `agent command exposed ${secret}`);
        }
      }
    });
  });

  it("passes only the selected agent credentials through the executor environment", async () => {
    await withEnvAsync(allProviderEnv, async () => {
      let executionEnv: Record<string, string> | undefined;
      await runAgentNode("claude", state(), {
        execStream: async (_cmd, _args, options) => {
          executionEnv = (options as { env?: Record<string, string> } | undefined)?.env;
          return { exit_code: 0, stdout: "", stderr: "" };
        },
      });
      assert.deepEqual(executionEnv, { PYTHONUNBUFFERED: "1", ANTHROPIC_API_KEY: "anthropic-secret" });
    });
  });

  it("scopes credential resolution per agent", () => {
    withEnv(allProviderEnv, () => {
      const claudeKeys = agentCredentialEnv("claude").map(([key]) => key);
      const codexKeys = agentCredentialEnv("codex").map(([key]) => key);
      const piKeys = agentCredentialEnv("pi").map(([key]) => key);

      assert.deepEqual(claudeKeys, ["ANTHROPIC_API_KEY"]);
      assert.ok(codexKeys.includes("OPENAI_API_KEY") && codexKeys.includes("CODEX_API_KEY"));
      assert.ok(!codexKeys.includes("ANTHROPIC_API_KEY"));
      assert.ok(piKeys.includes("PI_API_KEY") && !piKeys.includes("OPENAI_API_KEY"));
    });
  });

  it("declares every key a resolver can emit", () => {
    // The declared list is what a local node strips from its inherited
    // environment. A resolver emitting an undeclared key would leave that key
    // inherited by every agent, so the two must not drift apart.
    withEnv(allProviderEnv, () => {
      for (const agent of AGENT_NAMES) {
        const declared = new Set(agentCredentialEnvNames(agent));
        for (const [key] of agentCredentialEnv(agent)) {
          assert.ok(declared.has(key), `${agent} emitted undeclared credential key ${key}`);
        }
      }
    });
  });

  it("collects every provider key across agents for local-node stripping", () => {
    const all = allAgentCredentialEnvNames();
    for (const agent of AGENT_NAMES) {
      for (const key of agentCredentialEnvNames(agent)) {
        assert.ok(all.includes(key), `${key} missing from the strip list`);
      }
    }
    assert.equal(all.length, new Set(all).size, "strip list must be deduplicated");
  });
});

describe("agent transcript budget", () => {
  it("defaults to 256 KiB and honors the documented override", () => {
    withEnv({ RELAY_AGENT_RESULT_LOG_LIMIT: "" }, () => {
      assert.equal(agentTranscriptLimit(), 262_144);
    });
    withEnv({ RELAY_AGENT_RESULT_LOG_LIMIT: "1048576" }, () => {
      assert.equal(agentTranscriptLimit(), 1_048_576);
    });
  });
});

describe("token usage accounting", () => {
  it("extracts Claude usage from assistant stream JSON", () => {
    const usage = extractTokenUsageFromJsonl([
      JSON.stringify({
        type: "assistant",
        message: {
          usage: {
            input_tokens: 10,
            output_tokens: 4,
            cache_creation_input_tokens: 3,
            cache_read_input_tokens: 2,
          },
        },
      }),
    ].join("\n"), "claude");

    assert.deepEqual(usage, { input: 10, output: 4, cache: 5, cacheRead: 2, cacheWrite: 3, total: 19, source: "claude" });
  });

  it("uses Claude's cumulative result usage instead of summing repeated stream snapshots", () => {
    const repeatedAssistant = {
      type: "assistant",
      message: {
        id: "msg_1",
        usage: {
          input_tokens: 3,
          output_tokens: 3,
          cache_creation_input_tokens: 100,
          cache_read_input_tokens: 0,
        },
      },
    };
    const usage = extractTokenUsageFromJsonl([
      JSON.stringify(repeatedAssistant),
      JSON.stringify(repeatedAssistant),
      JSON.stringify({
        type: "result",
        usage: {
          input_tokens: 3,
          output_tokens: 3,
          cache_creation_input_tokens: 100,
          cache_read_input_tokens: 0,
        },
      }),
    ].join("\n"), "claude");

    assert.deepEqual(usage, { input: 3, output: 3, cache: 100, cacheRead: 0, cacheWrite: 100, total: 106, source: "claude" });
  });

  it("sums Claude's per-turn results when a live message added a second turn", () => {
    const assistant = (id: string, output: number) => JSON.stringify({
      type: "assistant",
      message: { id, usage: { input_tokens: 2, output_tokens: output, cache_read_input_tokens: 10 } },
    });
    const result = (output: number, cacheRead: number) => JSON.stringify({
      type: "result",
      usage: { input_tokens: 2, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0 },
    });
    const usage = extractTokenUsageFromJsonl([
      assistant("msg_1", 1497), result(1497, 649),
      assistant("msg_2", 6), result(6, 55551),
      // A third turn cut off before its result still counts its message.
      assistant("msg_3", 4),
    ].join("\n"), "claude");

    assert.deepEqual(usage, {
      input: 6, output: 1507, cache: 56210, cacheRead: 56210, cacheWrite: 0, total: 57723, source: "claude",
    });
  });

  it("counts each Claude message once when the run ends without a result event", () => {
    const blockEvent = (id: string, output: number) => JSON.stringify({
      type: "assistant",
      message: {
        id,
        usage: { input_tokens: 5, output_tokens: output, cache_read_input_tokens: 50 },
      },
    });
    // Two content blocks of msg_1 repeat its usage; msg_2 is a second call.
    const usage = extractTokenUsageFromJsonl([
      blockEvent("msg_1", 2),
      blockEvent("msg_1", 2),
      blockEvent("msg_2", 7),
    ].join("\n"), "claude");

    assert.deepEqual(usage, { input: 10, output: 9, cache: 100, cacheRead: 100, cacheWrite: 0, total: 119, source: "claude" });
  });

  it("headlines fresh tokens and reads legacy combined cache as cache reads", () => {
    assert.equal(freshTokens({ input: 10, output: 5, cache: 120, cacheRead: 100, cacheWrite: 20, total: 135 }), 35);
    assert.equal(freshTokens({ input: 10, output: 5, cache: 120, total: 135 }), 15);
    assert.deepEqual(
      mergeTokenUsage([
        { input: 1, output: 2, cache: 3, total: 6 },
        { input: 1, output: 1, cache: 5, cacheRead: 4, cacheWrite: 1, total: 7 },
      ]),
      { input: 2, output: 3, cache: 8, cacheRead: 7, cacheWrite: 1, total: 13 },
    );
  });

  it("extracts Codex/OpenAI-style usage from the final JSON event", () => {
    const usage = extractTokenUsageFromJsonl([
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({
        type: "turn.completed",
        usage: {
          prompt_tokens: 12,
          completion_tokens: 8,
          prompt_tokens_details: { cached_tokens: 6 },
        },
      }),
    ].join("\n"), "codex");

    assert.deepEqual(usage, { input: 6, output: 8, cache: 6, cacheRead: 6, cacheWrite: 0, total: 20, source: "codex" });
  });

  it("separates Codex cached_input_tokens from uncached input", () => {
    const usage = extractTokenUsageFromJsonl(JSON.stringify({
      type: "turn.completed",
      usage: {
        input_tokens: 100,
        cached_input_tokens: 80,
        output_tokens: 10,
      },
    }), "codex");

    assert.deepEqual(usage, { input: 20, output: 10, cache: 80, cacheRead: 80, cacheWrite: 0, total: 110, source: "codex" });
  });

  it("sums usage across multiple reported model calls", () => {
    const usage = extractTokenUsageFromJsonl([
      JSON.stringify({ type: "turn.completed", usage: { prompt_tokens: 10, completion_tokens: 4 } }),
      JSON.stringify({ type: "turn.completed", usage: { prompt_tokens: 8, completion_tokens: 3 } }),
    ].join("\n"), "codex");

    assert.deepEqual(usage, { input: 18, output: 7, cache: 0, cacheRead: 0, cacheWrite: 0, total: 25, source: "codex" });
  });

  it("counts each finalized Pi message once and includes cache reads and writes", () => {
    const message = {
      role: "assistant",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 20,
        cacheWrite: 4,
        totalTokens: 39,
      },
    };
    const usage = extractTokenUsageFromJsonl([
      JSON.stringify({ type: "message_start", message }),
      JSON.stringify({ type: "message_update", message }),
      JSON.stringify({ type: "message_end", message }),
      JSON.stringify({ type: "turn_end", message }),
    ].join("\n"), "pi");

    assert.deepEqual(usage, { input: 10, output: 5, cache: 24, cacheRead: 20, cacheWrite: 4, total: 39, source: "pi" });
  });

  it("does not estimate usage when JSONL has no reported counts", () => {
    assert.equal(extractTokenUsageFromJsonl(JSON.stringify({ type: "turn.completed" })), undefined);
  });

  it("materializes token usage onto runs and sessions", () => {
    const sessionId = "ses_tokens";
    const events = [
      relayEvent("session.created", sessionId, {
        workspacePath: "/workspace",
        taskGoal: "count tokens",
        participants: ["human", "codex"],
      }),
      relayEvent("collaboration.round.started", sessionId, {
        manifest: {
          contract: { name: "relay.collaboration.round", version: 2 },
          collaborationId: "col_1",
          roundId: "round_1",
          source: "task",
          purpose: "accomplish",
          strategy: "coordinate",
          address: { kind: "room" },
          assignments: [{ assignmentId: "assignment_1", agentId: "agent_builder", mode: "action", phase: "execution" }],
          completionPolicy: "assigned_work",
          workGraph: {
            contract: { name: "relay.collaboration.work-graph", version: 1 },
            items: [{
              workItemId: "assignment_1",
              assignmentId: "assignment_1",
              ownerAgentId: "agent_builder",
              delegationAuthority: "conductor",
              kind: "coordination",
              objective: "Implement the migration.",
              dependsOnWorkItemIds: [],
              required: true,
            }],
            completion: { kind: "all_required", resultOwnerWorkItemId: "assignment_1" },
            delegationPolicy: { authority: "conductor", policy: "sequential-role-delegation-v1" },
          },
        },
      }),
      relayEvent("agent.started", sessionId, {
        runId: "run_1",
        assignmentId: "assignment_1",
        workItemId: "assignment_1",
        delegationAuthority: "conductor",
        dependsOnWorkItemIds: ["work_plan"],
        workKind: "implementation",
        agent: "codex",
        role: "fixer",
        logicalAgentId: "agent_builder",
        placementId: "placement_1",
        daemonNodeId: "node_1",
        agentVersion: 7,
        workspaceIdentity: { workspacePath: "/workspace" },
        brief: "Implement the migration.",
        coordinator: true,
        teamSnapshot: {
          teamId: "team_1",
          memberAgentIds: ["agent_builder", "agent_reviewer"],
          leadAgentId: "agent_builder",
        },
        teamPhase: "execution",
      }),
      relayEvent("agent.completed", sessionId, {
        runId: "run_1",
        agent: "codex",
        status: "completed",
        exitCode: 0,
        tokenUsage: { input: 5, output: 7, cache: 3, total: 15, source: "codex" },
      }),
    ];

    const session = materializeEvents(events);

    assert.deepEqual(session.agentRuns[0].tokenUsage, { input: 5, output: 7, cache: 3, total: 15, source: "codex" });
    assert.equal(session.agentRuns[0].logicalAgentId, "agent_builder");
    assert.equal(session.agentRuns[0].placementId, "placement_1");
    assert.equal(session.agentRuns[0].daemonNodeId, "node_1");
    assert.equal(session.agentRuns[0].agentVersion, 7);
    assert.deepEqual(session.agentRuns[0].workspaceIdentity, { workspacePath: "/workspace" });
    assert.equal(session.agentRuns[0].assignmentId, "assignment_1");
    assert.equal(session.agentRuns[0].workItemId, "assignment_1");
    assert.equal(session.agentRuns[0].delegationAuthority, "conductor");
    assert.deepEqual(session.agentRuns[0].dependsOnWorkItemIds, ["work_plan"]);
    assert.equal(session.agentRuns[0].workKind, "implementation");
    assert.equal(session.agentRuns[0].brief, "Implement the migration.");
    assert.equal(session.agentRuns[0].coordinator, true);
    assert.equal(session.agentRuns[0].teamPhase, "execution");
    assert.deepEqual(session.agentRuns[0].teamSnapshot?.memberAgentIds, ["agent_builder", "agent_reviewer"]);
    assert.equal(session.activeCollaborationId, "col_1");
    assert.equal(session.activeRoundId, "round_1");
    assert.equal(session.collaborationRevision, 1);
    assert.equal(session.collaborationRounds[0]?.strategy, "coordinate");
    assert.equal(session.collaborationRounds[0]?.workGraph?.items[0]?.ownerAgentId, "agent_builder");
    assert.deepEqual(session.tokenUsage, { input: 5, output: 7, cache: 3, cacheRead: 3, cacheWrite: 0, total: 15 });
  });

  it("clears pending feedback when materializing terminal session events", () => {
    const sessionId = "ses_terminal_feedback";
    const events = [
      relayEvent("session.created", sessionId, {
        workspacePath: "/workspace",
        taskGoal: "finish session",
        participants: ["human", "codex"],
      }),
      relayEvent("session.status", sessionId, {
        status: "waiting_for_human",
        phase: "feedback",
        pendingDecision: "feedback",
      }),
      relayEvent("session.completed", sessionId, {
        outcome: "done",
      }),
    ];

    const session = materializeEvents(events);

    assert.equal(session.status, "completed");
    assert.equal(session.pendingDecision, undefined);
  });

  it("clears pending feedback when materializing cancel decisions", () => {
    const sessionId = "ses_cancel_feedback";
    const events = [
      relayEvent("session.created", sessionId, {
        workspacePath: "/workspace",
        taskGoal: "cancel session",
        participants: ["human", "codex"],
      }),
      relayEvent("session.status", sessionId, {
        status: "waiting_for_human",
        phase: "feedback",
        pendingDecision: "feedback",
      }),
      relayEvent("human.decision", sessionId, {
        decision: {
          id: "dec_cancel",
          kind: "cancel",
          createdAt: new Date().toISOString(),
        },
      }),
    ];

    const session = materializeEvents(events);

    assert.equal(session.status, "cancelled");
    assert.equal(session.pendingDecision, undefined);
  });

  it("applies session.renamed to the materialized title", () => {
    const sessionId = "ses_titled";
    const base = materializeEvents([
      relayEvent("session.created", sessionId, {
        workspacePath: "/workspace",
        taskGoal: "fix the auth redirect bug",
        participants: ["human"],
      }),
    ]);
    // Unset by default — callers fall back to taskGoal for the label.
    assert.equal(base.title, undefined);

    const renamed = materializeEvents([
      relayEvent("session.created", sessionId, {
        workspacePath: "/workspace",
        taskGoal: "fix the auth redirect bug",
        participants: ["human"],
      }),
      relayEvent("session.renamed", sessionId, { title: "Auth bug" }),
    ]);
    assert.equal(renamed.title, "Auth bug");
  });
});

describe("agent registry", () => {
  it("validates agent names through the registry", () => {
    assert.equal(isAgentName("claude"), true);
    assert.equal(isAgentName("opencode"), true);
    assert.equal(isAgentName("gpt"), false);
    assert.equal(isAgentName(42), false);
  });

  it("includes registered agents in a stable order", () => {
    assert.deepEqual(AGENT_NAMES, ["claude", "pi", "codex", "opencode", "antigravity", "grok"]);
    assert.equal(agentNameList(), "claude, pi, codex, opencode, antigravity, grok");
  });

  it("exposes one adaptive command for every agent", () => {
    for (const agent of AGENT_NAMES) {
      assert.equal(typeof getAgent(agent).buildCommand, "function");
    }
  });

  it("rejects Grok readiness when models exits zero with a signed-out catalog", () => {
    const home = mkdtempSync(join(tmpdir(), "relay-grok-readiness-"));
    const cli = join(home, "grok");
    try {
      writeFileSync(cli, '#!/bin/sh\nif [ "$1" = "models" ]; then printf "%s\\n" "You are not authenticated." "Default model: default"; fi\n');
      chmodSync(cli, 0o755);
      withEnv({ PATH: `${home}:${process.env.PATH}`, RELAY_RUN_AS_CURRENT_USER: "1", RELAY_AGENT_HOME: home, RELAY_AGENT_WORKSPACE: home }, () => {
        const result = runShellCommand(getAgent("grok").preflight.command());
        assert.equal(result.exit_code, 1);
        assert.match(result.stderr, /grok login/);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("tracks failures per agent and resets on success", () => {
    const base = state();
    const afterFail = withFailure(base, "opencode", true);
    assert.equal(afterFail.opencode, 1);
    const afterSecond = withFailure({ ...base, agent_failures: afterFail }, "opencode", true);
    assert.equal(afterSecond.opencode, 2);
    const afterPass = withFailure({ ...base, agent_failures: afterSecond }, "opencode", false);
    assert.equal(afterPass.opencode, 0);
    assert.equal(failureCount({ ...base, agent_failures: { codex: 3 } }, "codex"), 3);
    assert.equal(failureCount(base, "pi"), 0);
  });
});

describe("produced-files protocol", () => {
  it("produced-files capability and snapshot reasons are on the wire protocol", async () => {
    const { DAEMON_CAPABILITY_PRODUCED_FILES } = await import("../src/daemon-node-protocol.js");
    assert.equal(DAEMON_CAPABILITY_PRODUCED_FILES, "produced-files");

    // A metadata-only report states why no bytes came with it; a snapshotted
    // one carries content and no reason. The type must permit exactly both.
    const skipped: DaemonGeneratedFile = {
      relativePath: "src/main.py",
      title: "main.py",
      bytes: 4096,
      contentType: "text/x-python",
      snapshotSkipped: "not-snapshotable-type",
    };
    const stored: DaemonGeneratedFile = {
      relativePath: "report.md",
      title: "report.md",
      bytes: 12,
      contentType: "text/markdown",
      contentBase64: "IyBSZXBvcnQK",
    };
    assert.equal(skipped.snapshotSkipped, "not-snapshotable-type");
    assert.equal(stored.snapshotSkipped, undefined);
  });
});
