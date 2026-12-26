"use client";

import "../../styles/features/form-options.css";
import "../../styles/features/admin-v2-provision.css";

import { useId, useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { AgentSkillPicker } from "./AgentSkillPicker";
import { useAgentSkillDraft } from "../../hooks/useAgentSkillDraft";
import { createAgent } from "../../api";
import { liveRunners, computerEfforts, computerCanSelectModel, computerReportedModels, computerUsesCustomModelEndpoint, runtimesForComputer } from "../../lib/createAgent";
import { ReasoningEffortField } from "./ReasoningEffortField";
import { agentEffort, modelHintKey, modelIdProblem, modelPolicyFor } from "../../lib/agentModels.ts";
import { AgentModelField } from "./AgentModelField";
import { useComputerOptions } from "../../hooks/useComputerOptions";
import { ComputerOptionsFeedback } from "../computer/ComputerOptionsFeedback";
import { ComputerSelect } from "../ComputerSelect";
import { USER_AGENT_RECORD_QUERY_KEY, USER_AGENTS_QUERY_KEY } from "../../hooks/useUserAgents";
import { agentLabel } from "../../lib/plan";
import { AGENT_NAMES } from "../../types";
import type { CreateAgentInput, ProjectListItem, AgentName, AgentRole, AgentRoleLevel, UserAgent } from "../../types";
import { AgentMark } from "../AgentMark";
import { AgentRoleSelect } from "./AgentRoleSelect";
import { AgentRoleLevelSelect } from "./AgentRoleLevelSelect";
import { RelayApiError } from "../../api-client/client";
import { PresetAvatarGrid } from "../PresetAvatarGrid";
import { randomPresetAvatar, isPresetAvatarUrl } from "../../lib/presetAvatars";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Drawer } from "@/components/ui/Drawer";
import { useUnsavedChangesGuard } from "@/hooks/useUnsavedChangesGuard";
import {
  ICON,
} from "../icons";
import { RadioGroup, RadioGroupChoice } from "@/components/ui/radio-group";
import { Alert } from "@/components/ui/alert";
import { useOnOpen } from "@/hooks/useKeyChange";

interface CreateAgentDialogProps {
  open: boolean;
  onClose: () => void;
  userId: string;
  /** Select the new Agent once all requested Skills are saved. */
  onCreated?: (agent: UserAgent) => void;
  projectBot?: { channelField?: React.ReactNode; channelChanged?: boolean; project: ProjectListItem; save: (profile: CreateAgentInput | null) => Promise<void> };
}

/**
 * Agent creation starts with the computer, runtime, and role. The computer
 * and runtime options come from the My Computers roster for the current user.
 */
export function CreateAgentDialog({ open, onClose, userId, onCreated, projectBot }: CreateAgentDialogProps) {
  const { t } = useTranslation();
  const project = projectBot?.project;
  const bot = project?.botAgent;
  const queryClient = useQueryClient();
  const skills = useAgentSkillDraft();
  const [created, setCreated] = useState<UserAgent | null>(null);
  const formId = useId();
  const avatarLabelId = useId();
  const computerLabelId = useId();
  const runtimeLabelId = useId();
  const roleLabelId = useId();
  const modelLabelId = useId();
  const computerTriggerRef = useRef<HTMLButtonElement>(null);
  const runtimeTriggerRef = useRef<HTMLButtonElement>(null);
  const roleTriggerRef = useRef<HTMLButtonElement>(null);
  const modelInputRef = useRef<HTMLInputElement>(null);
  const optionalFieldsRef = useRef<HTMLDetailsElement>(null);

  const computers = useComputerOptions(userId, open);
  const { nodeLikes, options: computerOptions } = computers;

  const [computerId, setComputerId] = useState("");
  const [pickedExecutorKind, setExecutorKind] = useState<AgentName | "">("");
  const [defaultRole, setDefaultRole] = useState<AgentRole | "">("");
  const [roleLevel, setRoleLevel] = useState<AgentRoleLevel | "">("");
  const roleLevelLabelId = useId();
  // A model belongs to the selected computer and runtime.
  const [effort, setEffort] = useState("");
  const [modelPick, setModelPick] = useState<{ kind: AgentName | ""; model: string }>({ kind: "", model: "" });
  const [displayName, setDisplayName] = useState("");
  const [initialBotAvatar] = useState(() => bot?.profileImageUrl || randomPresetAvatar("project-bots"));
  const [profileImageUrl, setProfileImageUrl] = useState(() => project ? initialBotAvatar : randomPresetAvatar("agents"));
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{
    computerId?: string;
    executorKind?: string;
    model?: string;
    defaultRole?: string;
  }>({});
  const [isBusy, setIsBusy] = useState(false);

  function clearFieldError(field: "computerId" | "executorKind" | "model" | "defaultRole") {
    setFieldErrors((previous) => {
      if (!(field in previous)) return previous;
      const next = { ...previous };
      delete next[field];
      return next;
    });
  }

  function selectRuntime(kind: AgentName) {
    setExecutorKind(kind);
    setEffort("");
    setModelPick({ kind: "", model: "" });
    clearFieldError("executorKind");
    clearFieldError("model");
  }

  const runtimeOptions = useMemo(
    (): AgentName[] =>
      computerId
        ? runtimesForComputer(nodeLikes, computerId).filter((kind): kind is AgentName =>
            AGENT_NAMES.includes(kind as AgentName),
          )
        : [],
    [nodeLikes, computerId],
  );

  useOnOpen(open, () => {
    skills.reset();
    setCreated(null);
    setComputerId(project?.computerId ?? "");
    setExecutorKind(bot?.executorKind ?? "");
    setDefaultRole(bot?.defaultRole ?? (project ? "planner" : ""));
    setRoleLevel(bot?.roleLevel ?? "");
    setEffort(bot ? agentEffort(bot) : "");
    setModelPick({ kind: bot?.executorKind ?? "", model: String(bot?.modelPolicy.model ?? "") });
    setDisplayName(project?.botName ?? "");
    setProfileImageUrl(project ? initialBotAvatar : randomPresetAvatar("agents"));
    setError(null);
    setFieldErrors({});
    setIsBusy(false);
  });

  // The runtime picked for a previous computer may not exist on the newly
  // selected one — it does not count rather than silently submitting a stale
  // pick. A computer with exactly one ready runtime has it pre-selected;
  // there is nothing to choose.
  const executorKind: AgentName | "" =
    pickedExecutorKind && (runtimeOptions.includes(pickedExecutorKind) || bot?.executorKind === pickedExecutorKind)
      ? pickedExecutorKind
      : runtimeOptions.length === 1 ? runtimeOptions[0] : "";
  // An outdated daemon would fail every run of a pinned model, so on such a
  // computer the agent is created on the runtime default.
  const canSelectModel = !executorKind || computerCanSelectModel(nodeLikes, computerId, executorKind);
  const customEndpoint = Boolean(executorKind) && computerUsesCustomModelEndpoint(nodeLikes, computerId, executorKind);
  const reportedModels = useMemo(
    () => (executorKind ? computerReportedModels(nodeLikes, computerId, executorKind) : []),
    [nodeLikes, computerId, executorKind],
  );
  const model = (canSelectModel || bot?.executorKind === executorKind) && executorKind && modelPick.kind === executorKind ? modelPick.model : "";
  const efforts = executorKind ? computerEfforts(nodeLikes, computerId, executorKind, model) : [];
  const modelProblem = modelIdProblem(model);

  const hasUnsavedChanges = project ? (
    projectBot?.channelChanged || profileImageUrl !== initialBotAvatar || displayName !== (project.botName ?? "") || pickedExecutorKind !== (bot?.executorKind ?? "")
    || defaultRole !== (bot?.defaultRole ?? "planner") || roleLevel !== (bot?.roleLevel ?? "")
    || effort !== (bot?.modelPolicy.reasoningEffort ?? "")
    || modelPick.model !== (bot?.modelPolicy.model ?? "")
  ) : Boolean(
    skills.dirty || computerId || executorKind || defaultRole || roleLevel || effort || model.trim() || displayName.trim(),
  );
  const confirmDiscardChanges = useUnsavedChangesGuard(open && hasUnsavedChanges && !isBusy);

  // While the computer list is still loading the select is disabled; say so
  // instead of showing the same placeholder as the empty selection state.
  const computerPlaceholder = computers.isLoading
    ? t("admin.loading")
    : t("agents_page.create_computer_placeholder");

  async function requestClose() {
    if (isBusy) return;
    if (await confirmDiscardChanges()) onClose();
  }

  async function finishCreation(agent: UserAgent) {
    try {
      await skills.save(agent.id);
    } catch {
      setError(t("skills.profile_partial"));
      return;
    }
    onCreated?.(agent);
    onClose();
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isBusy) return;
    if (created) {
      setIsBusy(true);
      try {
        await finishCreation(created);
      } finally {
        setIsBusy(false);
      }
      return;
    }
    if (project && (!displayName.trim() || displayName.includes("@"))) {
      setError(t("project_manager.invalid_name"));
      return;
    }
    if (!computerId || !executorKind || modelProblem || !defaultRole) {
      const nextErrors: typeof fieldErrors = {};
      if (!computerId) nextErrors.computerId = t("agents_page.create_computer_required");
      if (!executorKind) nextErrors.executorKind = t("agents_page.create_runtime_required");
      if (modelProblem) nextErrors.model = t(`agents_page.model_error_${modelProblem}`);
      if (!defaultRole) nextErrors.defaultRole = t("agents_page.create_role_required");
      setFieldErrors(nextErrors);
      // Move focus to the first invalid control so keyboard and
      // screen-reader users land on the problem, not back at the top.
      if (!computerId) computerTriggerRef.current?.focus();
      else if (!executorKind) runtimeTriggerRef.current?.focus();
      else if (!defaultRole) roleTriggerRef.current?.focus();
      else if (modelProblem) {
        if (optionalFieldsRef.current) optionalFieldsRef.current.open = true;
        modelInputRef.current?.focus();
      }
      return;
    }
    setFieldErrors({});
    setError(null);
    setIsBusy(true);
    try {
      const profile: CreateAgentInput = {
        computerId,
        executorKind,
        defaultRole,
        ...(roleLevel ? { roleLevel } : {}),
        ...(model.trim() || effort ? { modelPolicy: modelPolicyFor(model, effort) } : {}),
        displayName: displayName.trim() || undefined,
        profileImageUrl,
      };
      if (projectBot) {
        await projectBot.save(profile);
        onClose();
        return;
      }
      const result = await createAgent(profile);
      setCreated(result.agent);
      queryClient.setQueryData([USER_AGENT_RECORD_QUERY_KEY, result.agent.id], result);
      if (!skills.dirty) await queryClient.invalidateQueries({ queryKey: [USER_AGENTS_QUERY_KEY] });
      await finishCreation(result.agent);
    } catch (err) {
      setError(err instanceof RelayApiError && err.code?.startsWith("project_bot_name_")
        ? t("project_manager.invalid_name") : t("agents_page.create_error", { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      setIsBusy(false);
    }
  }

  const installed = executorKind && !project
    ? liveRunners(nodeLikes, computerId, executorKind).flatMap(node => node.agentInventory?.[executorKind]?.skills ?? [])
    : [];
  const roleLevelField = (
    <Field
      label={t("role_levels.label")}
      labelId={roleLevelLabelId}
      optional={t("admin.v2.optional")}
      wrapper="div"
    >
      <AgentRoleLevelSelect
        value={roleLevel}
        onChange={setRoleLevel}
        labelledBy={roleLevelLabelId}
        disabled={isBusy}
      />
    </Field>
  );

  return (
    <Drawer
      open={open}
      onClose={() => { void requestClose(); }}
      kicker={project?.name}
      title={t(project ? bot ? "project_manager.change" : "project_manager.assign_role" : "agents_page.create_title")}
      width="form"
      footerNotice={error ? <Alert variant="boxed">{error}</Alert> : undefined}
      footer={
        <>
          {bot && projectBot ? (
            <Button type="button" variant="destructive" disabled={isBusy} onClick={async () => {
              setIsBusy(true);
              try {
                await projectBot.save(null);
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setIsBusy(false);
              }
            }}>
              {t("project_manager.delete_bot")}
            </Button>
          ) : null}
          <Button size="cta" type="button" variant="ghost" onClick={() => { void requestClose(); }} disabled={isBusy}>
            {t("admin.v2.cancel")}
          </Button>
          <Button size="cta" type="submit" form={formId} loading={isBusy} disabled={!created && (computers.isLoading || computerOptions.length === 0)}>
            {isBusy ? t("agents_page.create_creating") : created ? t("skills.profile_retry") : t(project ? "project.member_save" : "agents_page.create_submit")}
          </Button>
        </>
      }
    >
      <form id={formId} className="adm-form create-agent-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
        {created ? <p>{created.displayName}</p> : (<>
        {project ? (
          <Field required label={t("project_manager.bot_name")} hint={t("project_manager.name_hint")}>
            <Input value={displayName} onChange={event => setDisplayName(event.target.value)}
              maxLength={64} disabled={isBusy} autoComplete="off" data-modal-initial-focus
              placeholder={t("project_manager.title")} />
          </Field>
        ) : null}
        {project ? (
          <Field label={t("project_manager.bot_icon")} labelId={avatarLabelId} wrapper="div"
            hint={!isPresetAvatarUrl("project-bots", profileImageUrl) ? t("project_manager.keep_avatar") : undefined}>
            <PresetAvatarGrid kind="project-bots" labelledBy={avatarLabelId} disabled={isBusy}
              value={profileImageUrl} onChange={setProfileImageUrl} />
          </Field>
        ) : null}
        <Field
          label={t("agents_page.create_computer_label")}
          labelId={computerLabelId}
          wrapper="div"
          required
          error={fieldErrors.computerId}
          errorId="create-agent-computer-error"
        >
          <ComputerSelect
            ref={computerTriggerRef}
            initialFocus={!project}
            options={computerOptions}
            value={computerId}
            onChange={(value) => {
              setComputerId(value);
              setEffort("");
              setModelPick({ kind: "", model: "" });
              clearFieldError("computerId");
              clearFieldError("model");
            }}
            placeholder={computerPlaceholder}
            disabled={!!project || isBusy || computers.isLoading || computerOptions.length === 0}
            labelledBy={computerLabelId}
            required
            error={Boolean(fieldErrors.computerId)}
            errorId="create-agent-computer-error"
          />
          <ComputerOptionsFeedback {...computers} empty={computerOptions.length === 0} />
        </Field>

        <Field
          label={t("agents_page.create_runtime_label")}
          labelId={runtimeLabelId}
          wrapper="div"
          required
          error={fieldErrors.executorKind}
          errorId="create-agent-runtime-error"
        >
          {/* Roving tabindex, arrow keys, and Home/End used to be written
              out here — the sixth copy of the radio pattern in this app.
              The shared group owns all of it; what is left is the card. */}
          <RadioGroup
            className="create-agent-runtime-picker grid grid-cols-2 gap-(--sp-2)"
            aria-labelledby={runtimeLabelId}
            aria-required="true"
            aria-invalid={Boolean(fieldErrors.executorKind) || undefined}
            aria-describedby={fieldErrors.executorKind ? "create-agent-runtime-error" : undefined}
            disabled={isBusy || !computerId || runtimeOptions.length === 0}
            value={executorKind || null}
            onValueChange={(value) => selectRuntime(value as AgentName)}
          >
            {runtimeOptions.map((kind, index) => {
              const selected = executorKind === kind;
              return (
                <RadioGroupChoice
                  key={kind}
                  ref={selected || (!executorKind && index === 0) ? runtimeTriggerRef : undefined}
                  value={kind}
                  className={`create-agent-runtime-option${selected ? " is-selected" : ""}`}
                  aria-label={agentLabel(kind)}
                >
                  <span className="create-agent-runtime-mark inline-flex items-center justify-center text-(--ink-2)" aria-hidden="true">
                    <AgentMark agent={kind} size={ICON.xl} />
                  </span>
                  {/* Only ready runtimes are offered, so a "Ready" line under
                      every card said nothing; the name is the whole card. */}
                  <span className="create-agent-runtime-option-name" translate="no">{agentLabel(kind)}</span>
                  <span className="create-agent-runtime-check" aria-hidden="true" />
                </RadioGroupChoice>
              );
            })}
          </RadioGroup>
          {/* Without a computer the group has no options, so the label
              would stand over nothing; say what unlocks it. */}
          {!computerId ? (
            <p className="adm-form-hint">{t("agents_page.create_runtime_pending")}</p>
          ) : runtimeOptions.length === 0 ? (
            <p className="adm-form-hint">{t("agents_page.create_runtime_empty")}</p>
          ) : null}
        </Field>

        {!project ? <Field
          label={t("admin.v2.agent_role_label")}
          labelId={roleLabelId}
          wrapper="div"
          required
          error={fieldErrors.defaultRole}
          errorId="create-agent-role-error"
        >
          <AgentRoleSelect
            value={defaultRole}
            onChange={(role) => {
              setDefaultRole(role);
              clearFieldError("defaultRole");
            }}
            labelledBy={roleLabelId}
            required
            triggerRef={roleTriggerRef}
            disabled={isBusy}
            error={Boolean(fieldErrors.defaultRole)}
            errorId="create-agent-role-error"
          />
        </Field> : null}

        {!project && roleLevelField}
        {!project && open && <AgentSkillPicker installed={installed} draft={skills} disabled={isBusy} />}
        {projectBot?.channelField}

        <details ref={optionalFieldsRef} className="task-drawer-more">
          <summary><span className="task-drawer-more-title">{t("backlog.more_options")}</span></summary>
          <div className="task-drawer-more-body">
            {!project ? <Field label={t("agents_page.create_name_label")} optional={t("admin.v2.optional")}>
              <Input
                name="create-agent-display-name"
                autoComplete="off"
                spellCheck={false}
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                placeholder={t("agents_page.create_name_placeholder")}
                maxLength={64}
                disabled={isBusy}
              />
            </Field> : null}
            {executorKind ? (
              <Field
                label={t("agents_page.model_label")}
                labelId={modelLabelId}
                wrapper="div"
                hint={canSelectModel ? t(modelHintKey(executorKind, { customEndpoint })) : t("agents_page.model_daemon_outdated")}
                error={fieldErrors.model}
                errorId="create-agent-model-error"
              >
                <AgentModelField
                  key={`${computerId}:${executorKind}`}
                  models={reportedModels}
                  customEndpoint={customEndpoint}
                  value={model}
                  onChange={(next) => {
                    setModelPick({ kind: executorKind, model: next });
                    if (!computerEfforts(nodeLikes, computerId, executorKind, next).includes(effort)) setEffort("");
                    clearFieldError("model");
                  }}
                  labelId={modelLabelId}
                  inputRef={modelInputRef}
                  disabled={isBusy || !canSelectModel}
                  error={Boolean(fieldErrors.model)}
                  errorId="create-agent-model-error"
                />
              </Field>
            ) : null}
            {executorKind ? (
              <ReasoningEffortField options={efforts} value={effort} onChange={setEffort} disabled={isBusy} />
            ) : null}
            {project ? roleLevelField : null}
          </div>
        </details>
        </>)}
      </form>
    </Drawer>
  );
}
