/** Shared pagination and deadline rules for POSIX and native model discovery. */
export const providerModelCollectorScript = String.raw`
const collectProviderModels = async (url, request) => {
  const deadline = Date.now() + 7000;
  const data = [], cursors = new Set();
  for (let page = 0; page < 100; page++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error('Model discovery timed out');
    const body = await request(url, remaining);
    if (!Array.isArray(body?.data)) throw Error('Invalid model catalog');
    for (const model of body.data) {
      if (typeof model?.id === 'string') data.push({id: model.id});
    }
    if (data.length > 10000) throw Error('Model catalog is too large');
    if (body.has_more !== true) return {data};
    const cursor = body.last_id;
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw Error('Invalid model cursor');
    cursors.add(cursor);
    const next = new URL(url);
    next.searchParams.set('after_id', cursor);
    url = next.toString();
  }
  throw Error('Too many model pages');
};
`;

/** curl receives credentials through stdin, never process arguments. */
export function providerModelRequestScript(agent: "claude" | "codex"): string {
  const endpoint = agent === "claude"
    ? String.raw`(process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1/models?limit=1000'`
    : String.raw`process.env.OPENAI_BASE_URL.replace(/\/+$/, '') + '/models'`;
  return providerModelCollectorScript + `
try {
  const { readFileSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const headers = readFileSync(0, 'utf8');
  const models = await collectProviderModels(${endpoint}, (url, timeoutMs) => {
    const response = spawnSync('curl', ['-fsS', '--max-time', String(timeoutMs / 1000), '-H', '@-', url], {
      input: headers, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4194304,
    });
    if (response.status !== 0) throw Error('Model request failed');
    return JSON.parse(response.stdout);
  });
  process.stdout.write(JSON.stringify(models));
} catch { /* Keep the runtime's local fallback when a complete list is unavailable. */ }
`;
}
