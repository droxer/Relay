/**
 * Which LLM an agent's runtime runs. `modelPolicy` is `{}` for the runtime's
 * own default or pins a model and/or reasoning effort; the daemon passes the id to the
 * runtime CLI's model flag.
 *
 * The options come from the runtime itself: each daemon asks its CLIs which
 * models they offer and reports them per computer (`agentModels`). They are a
 * shortcut, not an allowlist — any well-formed id can still be entered as a
 * custom model. The shape rule mirrors backend/relay/core/model_policy.py.
 */
import type { AgentName } from "../types.ts";

export const MODEL_ID_MAX_LENGTH = 128;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]+-]*$/;

/**
 * The runtime-reported ids to offer. None behind a custom endpoint: a proxy or
 * compatible provider serves its own catalog, so the runtime's vendor ids
 * would only fail when the run starts.
 */
export function suggestedModels(
  reported: readonly string[] | undefined,
  { customEndpoint = false }: { customEndpoint?: boolean } = {},
): readonly string[] {
  if (customEndpoint) return [];
  return reported ?? [];
}

/**
 * The offered models that match what was typed, case-insensitively: ids that
 * start with it first, then ids that contain it, each in the runtime's order.
 * A field that already holds an offered id lists them all, so reopening the
 * picker after a pick shows the alternatives rather than the pick alone.
 */
export function filterModels(models: readonly string[], query: string): readonly string[] {
  const needle = query.trim().toLowerCase();
  if (!needle || models.includes(query.trim())) return models;
  const prefix: string[] = [];
  const contains: string[] = [];
  for (const model of models) {
    const id = model.toLowerCase();
    if (id.startsWith(needle)) prefix.push(model);
    else if (id.includes(needle)) contains.push(model);
  }
  return [...prefix, ...contains];
}

/**
 * The i18n key explaining what to enter for `kind`. Pi picks the provider
 * from a qualified id ("openai/gpt-5"); a custom endpoint needs an id it serves.
 */
export function modelHintKey(
  kind: AgentName | "" | undefined,
  { customEndpoint = false }: { customEndpoint?: boolean } = {},
): string {
  if (customEndpoint) return "agents_page.model_hint_custom_endpoint";
  if (kind === "pi") return "agents_page.model_hint_pi";
  return "agents_page.model_hint";
}

/** The model an agent pins, or "" when it uses the runtime default. */
export function agentModel(agent: { modelPolicy?: Record<string, unknown> }): string {
  const model = agent.modelPolicy?.model;
  return typeof model === "string" ? model.trim() : "";
}

export function agentEffort(agent: { modelPolicy?: Record<string, unknown> }): string {
  const effort = agent.modelPolicy?.reasoningEffort;
  return typeof effort === "string" ? effort : "";
}

export function effortOptions(catalog: Record<string, string[]> | undefined, model: string): string[] {
  const levels = catalog?.[model.trim()];
  return Array.isArray(levels) ? levels : [];
}

export function modelPolicyFor(model: string, reasoningEffort = "") {
  const trimmed = model.trim();
  return { ...(trimmed ? { model: trimmed } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) };
}

export type ModelIdProblem = "too_long" | "invalid";

/** Why a typed model id would be refused, or null when it is acceptable. Blank means default. */
export function modelIdProblem(model: string): ModelIdProblem | null {
  const trimmed = model.trim();
  if (!trimmed) return null;
  if (trimmed.length > MODEL_ID_MAX_LENGTH) return "too_long";
  return MODEL_ID.test(trimmed) ? null : "invalid";
}
