// Deterministic Agent Runtime for the real-backend report integration tests.
// Only model execution and deliberate network faults are substituted.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runRelayDaemon } from '../../dist/index.js';
import { TerminalOutbox } from '../../dist/terminal-outbox.js';

const profile = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const origin = new URL(profile.url);
if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1') throw new Error('E2E requires a disposable loopback backend.');
if (process.argv[3] === 'retry') {
  const outbox = new TerminalOutbox(join(profile.root, 'state', 'terminal-events'));
  outbox.retryQuarantined(process.argv[4], 'e2e-human-intervention');
  process.exit(0);
}
const trace = (kind, fields = {}) => appendFileSync(join(profile.root, 'trace.jsonl'), JSON.stringify({ kind, at: Date.now(), ...fields }) + '\n');
const commands = new Map();
const launched = new Set();
const usedFaults = new Set();
const languageCasesPath = join(profile.root, 'language-cases.json');
const stop = new AbortController();
process.on('SIGTERM', () => stop.abort());
process.on('SIGINT', () => stop.abort());

function faults() {
  try { return JSON.parse(readFileSync(join(profile.root, 'faults.json'), 'utf8')); }
  catch { return {}; }
}

const shellWord = String.raw`('(?:[^']|'\\'')+'|[A-Za-z0-9_@%+=:,./-]+)`;
const codexPromptFile = new RegExp(`(?: --prompt-file ${shellWord} < /dev/null| - < ${shellWord})$`);

function stagedPromptPath(script) {
  const match = codexPromptFile.exec(script);
  const word = match?.[1] ?? match?.[2];
  return word?.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
}

function reportBody(init) {
  const compressed = new Headers(init.headers).get('content-encoding') === 'gzip';
  return JSON.parse(compressed ? gunzipSync(init.body).toString('utf8') : init.body);
}

const transport = async (url, init) => {
  const path = new URL(String(url)).pathname;
  if (path.endsWith('/commands') || path.endsWith('/heartbeat')) trace('request', { path });
  if ((path.endsWith('/events') || path.endsWith('/reports')) && faults().kind === 'offline-terminal') {
    const body = reportBody(init);
    const events = body.reports?.map(report => JSON.parse(report.body)) ?? [body];
    if (events.some(event => ['run.completed', 'run.cancelled', 'run.failed'].includes(event.type))) {
      trace('offline-terminal');
      throw new Error('E2E terminal transport unavailable until restart');
    }
  }
  const response = await fetch(url, init);
  if (path.endsWith('/commands') || path.endsWith('/heartbeat')) trace('connection-response', { path, status: response.status });
  if (path.endsWith('/commands') && response.ok) {
    for (const command of (await response.clone().json()).commands ?? []) {
      if (command.type === 'run.start') commands.set(command.id, command);
    }
  }
  if (path.endsWith('/daemon-node-registrations') && response.ok) {
    const { runtimeMetadataPending, status } = JSON.parse(init.body);
    if (status !== 'stopped') trace('registered', { pid: process.pid, runtimeMetadataPending });
  }
  if (path.endsWith('/events') || path.endsWith('/reports')) {
    const sent = reportBody(init);
    const reports = path.endsWith('/reports') ? sent.reports : [];
    const result = await response.clone().json().catch(() => ({}));
    trace('response', { path, status: response.status, type: sent.type, receipts: result.receipts, detail: result.detail });
    const fault = faults();
    const matches = reports.length || ['run.completed', 'run.cancelled', 'run.failed'].includes(sent.type);
    if (matches && fault.id && !usedFaults.has(fault.id) && response.ok) {
      usedFaults.add(fault.id);
      if (fault.kind === 'duplicate') {
        const duplicate = await fetch(url, init);
        trace('duplicate', { status: duplicate.status, body: await duplicate.json() });
      } else if (fault.kind === 'ack-loss') {
        await response.body?.cancel();
        trace('ack-loss', { id: fault.id });
        throw new Error('E2E acknowledgement lost after server commit');
      }
    }
  }
  return response;
};

const environment = {
  sandboxMode: profile.parallelWorkflow ? 'boxlite' : 'none', ensureAgentReady: async () => {}, close: async () => {},
  async acquireWorkspace(workspace) {
    return { ensureAgentReady: this.ensureAgentReady,
      execStream: (cmd, args, options) => this.execStream(cmd, args, { ...options, probeWorkspace: workspace }),
      release: () => {} };
  },
  async execStream(_cmd, args, options) {
    if (args?.[1]?.includes("printf 'SKILL") || args?.[1]?.includes('emit()')) return { exit_code: 0, stdout: '', stderr: '' };
    const script = args.join(' ');
    const promptFile = stagedPromptPath(script);
    const prompt = promptFile ? readFileSync(promptFile, 'utf8') : script;
    const command = [...commands.values()].find(item => !launched.has(item.id)
      && (item.workflowIsolation ? prompt.includes(item.runId)
        : resolve(profile.workspace, item.workspaceSubpath ?? `.threads/${item.sessionId}`) === resolve(options.probeWorkspace)));
    if (!command) throw new Error(`E2E cannot identify workspace ${options.probeWorkspace}`);
    launched.add(command.id);
    trace('launch', { commandId: command.id, runId: command.runId, sessionId: command.sessionId,
      promptStaged: Boolean(promptFile),
      priorConversation: command.state?.prior_conversation,
      ...(profile.workflow ? { brief: command.state?.assignment_brief } : {}),
      ...(command.workflowIsolation ? { source: readFileSync(join(options.probeWorkspace, 'input.txt'), 'utf8'),
        workspace: options.probeWorkspace } : {}) });
    if (command.workflowIsolation) writeFileSync(join(options.probeWorkspace, 'input.txt'), command.runId);
    const userRequest = prompt.split('[User]\n').at(-1);
    const languageCases = existsSync(languageCasesPath) ? JSON.parse(readFileSync(languageCasesPath, 'utf8')) : [];
    const languageCase = languageCases.find(({ input }) => command.state.task_goal === input && userRequest.startsWith(input));
    const hasLanguagePolicy = prompt.includes('Match the language and script')
      && prompt.includes('latest substantive request for all user-facing prose')
      && prompt.includes('progress updates, any visible reasoning summaries, and the final reply')
      && prompt.includes('Honor explicit output language requests')
      && prompt.includes('use brief progress messages in the same language');
    const reviewWorker = !command.state?.automation_report && existsSync(join(profile.root, 'execution-review'));
    const items = languageCase && hasLanguagePolicy ? [
      { type: 'reasoning', text: 'Checking the approach in the original runtime language.' },
      { type: 'agent_message', text: languageCase.progress },
      { type: 'agent_message', text: languageCase.reply },
    ] : Array.from({ length: 8 }, (_, index) => ({ type: 'agent_message', text: `E2E reply ${index} for ${command.runId}` }));
    if (command.state?.automation_report) {
      const required = {
        codex: ["read-only", "features.shell_tool=false"],
        opencode: ["--standalone", "--agent relay-discussion", '"effect":"deny"'],
        antigravity: ["--no-server", "command(*)", "mcp(*)", "write_file(*)", "read_file(*)"],
      }[command.agent];
      if (!required?.every(flag => script.includes(flag)) || /--dangerously|--auto|--trusted/.test(script)) {
        throw new Error("Unsafe discussion command");
      }
    }
    if (command.state?.automation_report && command.state.task_goal.startsWith("Group chat.")) {
      const data = JSON.parse(command.state.task_goal.split("\n").at(-1));
      const initial = !data.messages.length;
      if (data.messages.length < 2) {
        trace("chat-start", { sessionId: command.sessionId });
        await sleep(1200);
        trace("chat-end", { sessionId: command.sessionId });
      }
      const text = data.topic === "Focus on mobile" ? "Mobile first"
        : initial ? "@Second Agent Could we cache this?"
        : data.topic.endsWith(" limit") ? `@${data.messages.length % 2 ? "E2E Agent" : "Second Agent"} Question ${data.messages.length}?`
        : data.messages.length === 1 ? "@E2E Agent How long?" : "Ten minutes";
      items.splice(0, items.length, { type: "agent_message", text });
    } else if (command.state?.automation_report && command.state.task_goal.startsWith("Summarize this group discussion")) {
      const { messages } = JSON.parse(command.state.task_goal.split("\n").at(-1));
      if (messages.at(-1)?.text !== "@E2E Agent Question 13?" || messages.length !== 14) throw new Error("Wrong discussion");
      items.splice(0, items.length, { type: "agent_message", text: "Question 13 remains open. No explicit agreement." });
    } else if (command.state?.automation_report && command.state.task_goal.startsWith("Discussion ")) {
      const data = JSON.parse(command.state.task_goal.split("\n").at(-1));
      const open = data.topic === "open";
      const summary = command.state.task_goal.includes("Adjudicate all submissions");
      if (open && (data.positions?.length ?? 0) < 2) {
        trace("opening-start");
        await sleep(1200);
        trace("opening-end");
      }
      const expectedCounts = open && summary ? [4] : open ? [1, 2, 3] : [2];
      if (data.positions ? !expectedCounts.includes(data.positions.length) : prompt.includes("private-proof")) {
        throw new Error("Discussion evidence delivered to wrong turn");
      }
      const reply = summary
        ? { status: open ? "decided" : data.topic, disagreement: data.topic === "consensus" ? "none" : "B costs less",
            recommendation: "A", rationale: "more reliable" }
        : { position: data.topic === "consensus" || data.role === "implementer" ? "A" : "B", evidence: "private-proof" };
      items.splice(0, items.length, { type: "agent_message", text: JSON.stringify(reply) });
    } else if (command.state?.automation_report && command.state.task_goal.startsWith("Independently compare")) {
      if (!prompt.includes("Report lifecycle E2E") || !prompt.includes("unrelated billing page")) {
        throw new Error("Missing execution review evidence");
      }
      items.splice(0, items.length, { type: "agent_message", text: JSON.stringify({ verdict: "scope_drift", evidence: 1 }) });
    } else if (command.state?.automation_report) {
      if (!prompt.includes("Compose a private Automation report") || !script.includes("read-only")
        || script.includes("dangerously-bypass")) throw new Error("Unsafe or missing report prompt");
      items.splice(0, items.length, { type: "agent_message", text: JSON.stringify({ notify: true, summary: "Three issues need review" }) });
    } else if (reviewWorker) {
      items.splice(0, items.length, { type: "agent_message", text: "I am redesigning the unrelated billing page." });
    }
    const stdout = [];
    if (reviewWorker) {
      const started = JSON.stringify({ type: "turn.started" }) + "\n";
      stdout.push(started);
      options.stdoutRenderer?.(started);
    }
    for (const [index, item] of items.entries()) {
      if (options.signal?.aborted) break;
      const event = command.agent === 'antigravity' ? { event: 'result', result: { status: 'SUCCESS', response: item.text } }
        : command.agent === 'opencode' ? { type: 'text', part: { text: item.text } }
        : { type: 'item.completed', item: { id: `reply-${index}`, ...item } };
      const chunk = JSON.stringify(event) + '\n';
      stdout.push(chunk);
      const rendered = options.stdoutRenderer?.(chunk);
      if (rendered) options.sink?.(rendered);
      await sleep(25);
    }
    if (command.agent === 'opencode' && !command.state?.automation_report) {
      const chunk = JSON.stringify({ type: 'step_finish', part: {
        cost: 0.0125, tokens: { input: 12, output: 7, cache: { read: 30, write: 2 } },
      } }) + '\n';
      stdout.push(chunk);
      options.stdoutRenderer?.(chunk);
    }
    while (reviewWorker && existsSync(join(profile.root, 'execution-review')) && !options.signal?.aborted) await sleep(20);
    while (existsSync(join(profile.root, 'hold')) && !options.signal?.aborted) await sleep(20);
    if (options.signal?.aborted) {
      trace('runtime-ended', { commandId: command.id, aborted: true });
      return { exit_code: 143, stdout: '', stderr: '', error_message: 'Cancelled in E2E' };
    }
    // A restricted report has only stdout. It must not write a work result.
    if (command.state?.automation_report) {
      trace('runtime-ended', { commandId: command.id, aborted: false });
      return { exit_code: 0, stdout: stdout.join(''), stderr: '' };
    }
    const completionFault = faults().kind;
    if (completionFault === 'omit-completion-report' || completionFault === 'stale-completion-report') {
      if (!prompt.includes('Only produce a report when the task explicitly requests one')) throw new Error('Expected optional completion');
      const suggestionPath = /At the end of this turn, write `([^`]+)`/.exec(prompt)?.[1];
      if (!suggestionPath) throw new Error('Missing suggestions path');
      mkdirSync(join(options.probeWorkspace, '.relay'), { recursive: true });
      if (completionFault === 'stale-completion-report') {
        const resultPath = /For a control decision or required handoff, write `([^`]+)`/.exec(prompt)?.[1];
        if (!resultPath) throw new Error('Missing decision path');
        writeFileSync(resultPath, JSON.stringify({ status: 'done', runId: 'another-run' }));
      }
      writeFileSync(suggestionPath, JSON.stringify({ nextSteps: ['Compare this edition with yesterday'] }));
      trace('runtime-ended', { commandId: command.id, aborted: false });
      return { exit_code: 0, stdout: stdout.join(''), stderr: '' };
    }
    const control = join(options.probeWorkspace, '.relay');
    mkdirSync(control, { recursive: true });
    let report = { status: 'done', runId: command.runId, work: { status: 'done' } };
    if (profile.workflow) {
      const example = /\[Finishing\][^\n]*\n[^\n]*\n(\{[^\n]+\})\n/.exec(prompt)?.[1];
      if (!example) throw new Error('Workflow prompt is missing its completion report example');
      report = JSON.parse(example);
      if (report.runId !== command.runId || report.work?.status !== 'done' || !report.work.evidence?.length) {
        throw new Error('Workflow completion example is missing its run binding or work evidence');
      }
      const names = Object.keys(report.work.outputs ?? {});
      if (names.includes('continuation report') && !command.state.assignment_brief.includes('Saved partial work')) {
        report = { status: 'continue', runId: command.runId, note: 'Saved partial work', work: { status: 'continue' } };
      }
      const failed = join(profile.root, 'verify-failed');
      if (names.includes('verify report') && !existsSync(failed)) {
        writeFileSync(failed, 'First verification deliberately omits its required output.');
        report.work.outputs = {};
      } else if (names.length && report.status === 'done') {
        report.work.outputs = Object.fromEntries(names.map(name => [name, `Recorded ${name} from ${command.runId}`]));
      }
      if (names.includes('reviewVerdict')) {
        const firstIteration = command.state.assignment_brief.includes('Workflow loop iteration 1 of ');
        report.work.outputs.reviewVerdict = firstIteration ? 'revise' : 'pass';
        if (firstIteration) report.work.outputs.reviewFeedback = 'Cover the empty input case.';
      }
    }
    // Follow the actual runtime prompt: concurrent Project runs receive private
    // result paths that differ from the state originally sent by the backend.
    const resultFile = /(?:When you stop|For a control decision or required handoff), write `([^`]+)`/.exec(prompt)?.[1];
    if (!resultFile) throw new Error('E2E runtime prompt is missing its result path');
    let hostResultFile = resultFile;
    if (environment.sandboxMode === 'boxlite') {
      // The simulated guest executes on the host, outside its /workspace mount.
      if (!resultFile.startsWith('/workspace/')) throw new Error('E2E BoxLite result path must be inside /workspace');
      hostResultFile = resultFile.slice('/workspace/'.length);
    }
    if (languageCase?.question) {
      const hasQuestionLanguagePolicy = hasLanguagePolicy
        && prompt.includes('Relay displays the question in "note"')
        && prompt.includes('each answer in "options"')
        && prompt.includes('reply language and script defined by the execution policy');
      report.status = report.work.status = 'blocked';
      report.note = hasQuestionLanguagePolicy ? languageCase.question : 'Which environment should I deploy to?';
      report.options = hasQuestionLanguagePolicy ? languageCase.options : ['Staging only', 'Staging and production'];
    }
    report.work.note = report.note ?? 'E2E completed.';
    report.work.evidence = [items.length === 8 ? 'Emitted eight deterministic replies.' : 'Emitted a reasoning summary and reply.'];
    if (profile.workflow && command.state.workflow_expected_outputs?.includes('recover decision')
        && !command.state.assignment_brief.includes('previous attempt supplied no usable progress')) {
      report = { status: 'done', runId: command.runId, work: { status: 'blocked' } };
    }
    writeFileSync(resolve(options.probeWorkspace, hostResultFile), JSON.stringify(report));
    trace('runtime-ended', { commandId: command.id, aborted: false });
    return { exit_code: 0, stdout: stdout.join(''), stderr: '' };
  },
};

try {
  await runRelayDaemon({ backendUrl: profile.url, sandboxId: profile.nodeId, token: profile.token,
    workspaceId: profile.workspaceId, workspacePath: profile.workspace, stateDir: join(profile.root, 'state'),
    sandbox: profile.parallelWorkflow ? 'boxlite' : 'none', environment, fetchFn: transport, signal: stop.signal, preflight: false,
    pollIntervalMs: 20, shutdownGraceMs: 100, echoAgentOutput: false,
    ...profile.daemonOptions,
    logger: { info: (message, fields) => trace('info', { message, ...fields }),
      warn: (message, fields) => trace('warn', { message, ...fields }),
      error: (message, fields) => trace('error', { message, ...fields }), output: () => {} },
  });
} catch (error) { trace('fatal', { message: error.stack }); process.exitCode = 1; }
