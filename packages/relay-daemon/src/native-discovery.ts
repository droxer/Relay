/** Node implementations of host discovery; output matches the existing guest record parsers. */
import type { AgentName } from 'relay-core';
import { providerModelCollectorScript } from './provider-models.js';
import { codexModelHelpersScript } from './codex-models.js';

const FILE_HELPERS = String.raw`
const fs = await import('node:fs'), path = await import('node:path');
const home = process.env.HOME || (await import('node:os')).homedir();
const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const json = text => { try { return JSON.parse(text); } catch { return {}; } };
const emit = (source, text) => { if (text) process.stdout.write(source + '\t' + Buffer.from(text).toString('base64') + '\n'); };
`;

export function nativeModelDiscoveryScript(agent: AgentName): string {
  return FILE_HELPERS + providerModelCollectorScript + codexModelHelpersScript + `const agent = ${JSON.stringify(agent)};\n` + String.raw`
const cli = async (args, timeoutMs, includeStderr = true) => {
  try { const r = await relayRun([agent === 'antigravity' ? 'agy' : agent, ...args], { capture: true, allowFailure: true, timeoutMs }); return r.code === 0 ? r.stdout + (includeStderr ? r.stderr : '') : ''; }
  catch { return ''; }
};
const api = async (url, headers) => {
  try {
    const models = await collectProviderModels(url, async (page, timeoutMs) => {
      const response = await fetch(page, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) throw Error('Model request failed');
      return response.json();
    });
    emit('api', JSON.stringify(models));
  } catch { /* Discovery keeps local CLI sources when the provider is unreachable. */ }
};
switch (agent) {
  case 'claude': {
    const config = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
    emit('help', await cli(['--help'], 2000));
    emit('settings', read(path.join(config, 'settings.json')));
    const account = json(read(path.join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json')));
    if (Array.isArray(account.additionalModelOptionsCache)) emit('account', '"additionalModelOptionsCache":' + JSON.stringify(account.additionalModelOptionsCache));
    const base = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
    const headers = {'anthropic-version':'2023-06-01'};
    if (process.env.ANTHROPIC_API_KEY) headers['x-api-key'] = process.env.ANTHROPIC_API_KEY;
    else if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
      headers.authorization = 'Bearer ' + process.env.CLAUDE_CODE_OAUTH_TOKEN;
      headers['anthropic-beta'] = 'oauth-2025-04-20';
    } else if (process.env.ANTHROPIC_AUTH_TOKEN) headers.authorization = 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN;
    else if (base === 'https://api.anthropic.com' || base === 'https://api.anthropic.com/v1') {
      const token = json(read(path.join(config, '.credentials.json'))).claudeAiOauth?.accessToken;
      if (token) { headers.authorization = 'Bearer ' + token; headers['anthropic-beta'] = 'oauth-2025-04-20'; }
    }
    if (headers.authorization || headers['x-api-key']) await api(base.replace(/\/v1$/, '') + '/v1/models?limit=1000', headers);
    break;
  }
  case 'codex': {
    const base = (process.env.OPENAI_BASE_URL || '').replace(/\/$/, '');
    const key = process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY;
    if (base && base !== 'https://api.openai.com' && base !== 'https://api.openai.com/v1') {
      if (key) await api(base + '/models', {authorization:'Bearer '+key});
    } else {
      const models = readCodexCatalog(await cli(['debug', 'models'], 5000, false))
        ?? readCodexCatalog(read(path.join(process.env.CODEX_HOME || path.join(home,'.codex'), 'models_cache.json')));
      if (models) emit('catalog', codexCatalogTokens(models));
    }
    break;
  }
  case 'pi': {
    const help = await cli(['update', '--help'], 2000);
    if (help.includes('--models')) await cli(['update', '--models'], 5000);
    emit('list', await cli(['--list-models']));
    break;
  }

  case 'opencode': {
    const help = await cli(['models', '--help'], 2000);
    emit('help', help);
    const flag = help.includes('--refresh') ? '--refresh' : help.includes('--standalone') ? '--standalone' : undefined;
    const fresh = flag ? await cli(['models', flag], 5000) : '';
    emit('list', fresh || await cli(['models']));
    break;
  }
  case 'antigravity': emit('list', await cli(['models'])); break;
  case 'grok': emit('list', await cli(['models'])); break;
}
`;
}

interface InventorySource { skillsPaths?: readonly string[]; mcpJson?: readonly string[]; mcpToml?: readonly string[] }
export function nativeInventoryScript(sources: Record<AgentName, InventorySource>): string {
  return FILE_HELPERS + `const sources = ${JSON.stringify(sources)};\n` + String.raw`
const configHomes = {
  claude: process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'),
  codex: process.env.CODEX_HOME || path.join(home, '.codex'),
  pi: process.env.PI_CODING_AGENT_DIR || path.join(home, '.pi'),
  antigravity: path.join(home, '.gemini'),
  grok: process.env.GROK_HOME || path.join(home, '.grok'),
};
for (const [agent, source] of Object.entries(sources)) {
  const config = configHomes[agent];
  if (!config) continue;
  const record = (kind, id, text) => emit(kind + '\t' + agent + '\t' + id, text);
  for (const directory of source.skillsPaths || []) {
    const root = path.join(config, directory);
    const walk = (directory, depth) => {
      if (depth > 4) return;
      let entries; try { entries = fs.readdirSync(directory, {withFileTypes:true}); } catch { return; }
      for (const entry of entries) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(file, depth + 1);
        else if (entry.isFile() && entry.name === 'SKILL.md') record('SKILL', path.relative(root,file).split(path.sep).join('/'), read(file));
      }
    };
    walk(root, 1);
  }
  for (const relative of [...(source.mcpJson || []), ...(source.mcpToml || [])]) {
    const file = agent === 'claude' ? path.join(process.env.CLAUDE_CONFIG_DIR || home, relative) : path.join(config, relative);
    record('MCP', relative, read(file));
  }
}
`;
}
