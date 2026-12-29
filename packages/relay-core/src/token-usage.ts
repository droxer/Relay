export interface TokenUsage {
  /** Uncached input tokens. */
  input: number;
  output: number;
  /** cacheRead + cacheWrite; kept so readers that predate the split still add up. */
  cache: number;
  /** Input served from the prompt cache (billed at a fraction of input). Absent on legacy records. */
  cacheRead?: number;
  /** Input written to the prompt cache (billed above input). Absent on legacy records. */
  cacheWrite?: number;
  /** Every token the run processed: input + output + cache. */
  total: number;
  source?: string;
  /** Run-scoped USD amount from the runtime. May be an estimate. */
  costUsd?: number;
  /** Only set when the provider explicitly reported the billed amount. */
  costFromProvider?: true;
}

const INPUT_KEYS = ["input", "inputTokens", "input_tokens", "promptTokens", "prompt_tokens"];
const OUTPUT_KEYS = ["output", "outputTokens", "output_tokens", "completionTokens", "completion_tokens"];
// Cache counts reported beside input (Claude, Pi). Generic "cache" counts are
// read hits: that is what every runtime reporting a single figure means.
const CACHE_READ_KEYS = [
  "cache",
  "cacheTokens",
  "cache_tokens",
  "cacheReadInputTokens",
  "cache_read_input_tokens",
  "cacheRead",
];
const CACHE_WRITE_KEYS = ["cacheCreationInputTokens", "cache_creation_input_tokens", "cache_write_input_tokens", "cacheWrite"];
// Cache hits reported inside input (Codex, OpenAI); subtracted from input.
const INCLUDED_CACHE_KEYS = ["cachedTokens", "cached_tokens", "cachedInputTokens", "cached_input_tokens"];

export function normalizeTokenUsage(value: unknown, source?: string): TokenUsage | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const rawInput = sumNumericFields(record, INPUT_KEYS);
  const output = sumNumericFields(record, OUTPUT_KEYS);
  const includedCache =
    sumNumericFields(record, INCLUDED_CACHE_KEYS) +
    sumNestedNumericFields(record, "prompt_tokens_details", ["cached_tokens", "cachedTokens"]);
  const cacheRead = sumNumericFields(record, CACHE_READ_KEYS) + includedCache;
  const cacheWrite = sumNumericFields(record, CACHE_WRITE_KEYS);
  const input = Math.max(0, rawInput - includedCache);
  return buildTokenUsage({ input, output, cacheRead, cacheWrite }, source);
}

export function mergeTokenUsage(values: Array<TokenUsage | undefined>): TokenUsage | undefined {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const value of values) {
    if (!value) continue;
    const { cacheRead, cacheWrite } = splitCache(value);
    totals.input += value.input;
    totals.output += value.output;
    totals.cacheRead += cacheRead;
    totals.cacheWrite += cacheWrite;
  }
  return buildTokenUsage(totals);
}

/**
 * Cache read/write for any record. A legacy record carries only the combined
 * `cache`; it is counted as reads, which is what almost all of it was.
 */
export function splitCache(usage: TokenUsage): { cacheRead: number; cacheWrite: number } {
  if (usage.cacheRead === undefined && usage.cacheWrite === undefined) {
    return { cacheRead: usage.cache, cacheWrite: 0 };
  }
  return { cacheRead: usage.cacheRead ?? 0, cacheWrite: usage.cacheWrite ?? 0 };
}

/**
 * The headline count: tokens the model freshly processed (input, output, and
 * cache writes). Cache reads are excluded; they dominate a long agent run's
 * total yet cost a tenth of input, so including them makes every turn read huge.
 */
export function freshTokens(usage: TokenUsage): number {
  return usage.total - splitCache(usage).cacheRead;
}

function buildTokenUsage(
  counts: { input: number; output: number; cacheRead: number; cacheWrite: number },
  source?: string,
): TokenUsage | undefined {
  const cache = counts.cacheRead + counts.cacheWrite;
  if (counts.input === 0 && counts.output === 0 && cache === 0) return undefined;
  return {
    input: counts.input,
    output: counts.output,
    cache,
    cacheRead: counts.cacheRead,
    cacheWrite: counts.cacheWrite,
    total: counts.input + counts.output + cache,
    ...(source ? { source } : {}),
  };
}

export function extractTokenUsageFromJsonl(text: string, source?: string): TokenUsage | undefined {
  const usage = new TokenUsageAccumulator(source);
  for (const line of text.split("\n")) usage.feed(line);
  return usage.finish();
}

export class TokenUsageAccumulator {
  private total?: TokenUsage;
  private turn?: TokenUsage;
  // Claude repeats one API message's usage on every content-block event, all
  // sharing message.id. Without a terminal result (crash, kill) the per-message
  // usage is all there is, so keep one entry per message.
  private readonly claudeMessages = new Map<string, TokenUsage>();
  // Result.usage covers only the main loop. Child messages may also arrive
  // after its result, so deduplicate them for the lifetime of the whole run.
  private readonly claudeSubagentMessages = new Map<string, TokenUsage>();
  private claudeMessageId?: string;

  private costUsd?: number;
  private costComplete = true;
  private costFromProvider = true;

  constructor(private readonly source?: string, private readonly resumed = false) {}

  feed(line: string): void {
    if (!line.trimStart().startsWith("{")) return;
    try { this.record(JSON.parse(line)); } catch { /* Ignore non-JSON diagnostics. */ }
  }

  record(event: unknown): void {
    const record = asRecord(event);
    if (!record) return;
    if (this.source === "claude" && record.type === "result") {
      // Replace the main loop's snapshots with its authoritative turn total.
      // An error result without counts must still retain the reported messages.
      const turn = normalizeTokenUsage(record.usage)
        ?? mergeTokenUsage([this.turn, ...this.claudeMessages.values()]);
      this.total = mergeTokenUsage([this.total, turn]);
      // Unlike usage, Claude's cost is cumulative across turns and can
      // include spend restored from a previous invocation on resume.
      this.costUsd = this.resumed ? undefined : reportedCost(record.total_cost_usd);
      this.costFromProvider = false;
      this.claudeMessages.clear();
      this.claudeMessageId = undefined;
      this.turn = undefined;
      return;
    }
    if (this.source === "claude" && record.type === "stream_event") {
      this.recordClaudeStream(asRecord(record.event));
      return;
    }
    if (this.source === "pi" && record.type !== "message_end") return;
    const usage = usageFromEvent(record) ?? (this.source === "opencode" && record.type === "step_finish"
      ? openCodeStepUsage(record) : undefined);
    if (!usage) return;
    if (this.source === "pi" || this.source === "opencode") {
      const messageUsage = asRecord(asRecord(record.message)?.usage);
      const cost = asRecord(messageUsage?.cost);
      const billed = this.source === "pi" && cost?.totalFromProvider === true;
      const amount = this.source === "pi" ? cost?.total : asRecord(record.part)?.cost;
      const price = reportedCost(amount, billed);
      if (price === undefined) this.costComplete = false;
      else this.costUsd = (this.costUsd ?? 0) + price;
      this.costFromProvider &&= billed;
    }
    const messageId = this.source === "claude" ? asRecord(record.message)?.id : undefined;
    if (typeof messageId === "string" && messageId) {
      this.recordClaudeMessage(messageId, usage, typeof record.parent_tool_use_id === "string" && Boolean(record.parent_tool_use_id));
    } else this.turn = mergeTokenUsage([this.turn, usage]);
  }

  finish(): TokenUsage | undefined {
    const merged = mergeTokenUsage([this.total, this.turn, ...this.claudeMessages.values(), ...this.claudeSubagentMessages.values()]);
    if (!merged) return undefined;
    const unfinished = this.source === "claude" && (this.turn || this.claudeMessages.size > 0);
    if (this.costComplete && !unfinished && this.costUsd !== undefined && Number.isFinite(this.costUsd)) {
      merged.costUsd = this.costUsd;
      if (this.costFromProvider) merged.costFromProvider = true;
    }
    return { ...merged, ...(this.source ? { source: this.source } : {}) };
  }

  private recordClaudeStream(event: Record<string, unknown> | undefined): void {
    if (!event) return;
    if (event.type === "message_stop") {
      this.claudeMessageId = undefined;
      return;
    }
    let usage: TokenUsage | undefined;
    if (event.type === "message_start") {
      const message = asRecord(event.message);
      this.claudeMessageId = typeof message?.id === "string" ? message.id : undefined;
      usage = normalizeTokenUsage(message?.usage);
    } else if (event.type === "message_delta") {
      usage = normalizeTokenUsage(event.usage);
    }
    if (this.claudeMessageId && usage) this.recordClaudeMessage(this.claudeMessageId, usage, false);
  }

  private recordClaudeMessage(id: string, usage: TokenUsage, subagent: boolean): void {
    const messages = subagent ? this.claudeSubagentMessages : this.claudeMessages;
    const previous = messages.get(id);
    // Stream deltas are cumulative patches, and content-block snapshots may
    // repeat older placeholder output. Keep the highest reported count per field.
    messages.set(id, buildTokenUsage({
      input: Math.max(previous?.input ?? 0, usage.input),
      output: Math.max(previous?.output ?? 0, usage.output),
      cacheRead: Math.max(previous?.cacheRead ?? 0, usage.cacheRead ?? 0),
      cacheWrite: Math.max(previous?.cacheWrite ?? 0, usage.cacheWrite ?? 0),
    })!);
  }
}

function openCodeStepUsage(event: Record<string, unknown>): TokenUsage | undefined {
  const tokens = asRecord(asRecord(event.part)?.tokens);
  const cache = asRecord(tokens?.cache);
  return normalizeTokenUsage({
    input: tokens?.input, output: numeric(tokens?.output) + numeric(tokens?.reasoning),
    cacheRead: cache?.read, cacheWrite: cache?.write,
  });
}

function usageFromEvent(event: unknown, source?: string): TokenUsage | undefined {
  const record = asRecord(event);
  if (!record) return undefined;
  return (
    normalizeTokenUsage(record.usage, source) ??
    normalizeTokenUsage(asRecord(record.message)?.usage, source) ??
    normalizeTokenUsage(asRecord(record.response)?.usage, source) ??
    normalizeTokenUsage(asRecord(record.result)?.usage, source)
  );
}

function sumNumericFields(record: Record<string, unknown>, keys: string[]): number {
  let total = 0;
  for (const key of keys) total += numeric(record[key]);
  return total;
}

function sumNestedNumericFields(record: Record<string, unknown>, key: string, fields: string[]): number {
  const nested = asRecord(record[key]);
  return nested ? sumNumericFields(nested, fields) : 0;
}

// Some runtimes use zero for a missing price. Only trust an explicit
// provider-reported zero as evidence of a free run.
function reportedCost(value: unknown, billed = false): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && (value > 0 || (billed && value === 0))
    ? value : undefined;
}

function numeric(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
