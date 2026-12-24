/** Read only top-level catalog entries and serialize each model's own metadata. */
export const codexModelHelpersScript = String.raw`
const readCodexCatalog = text => {
  try {
    const catalog = JSON.parse(text);
    const models = Array.isArray(catalog) ? catalog : catalog?.models;
    return Array.isArray(models) ? models.filter(model => typeof model?.slug === 'string') : undefined;
  } catch { return undefined; }
};
const codexCatalogTokens = models => models.flatMap(model => ['slug', 'visibility', 'priority', 'supported_reasoning_levels']
  .filter(key => model[key] !== undefined)
  .map(key => JSON.stringify(key) + ':' + JSON.stringify(
    key === 'supported_reasoning_levels' && Array.isArray(model[key])
      ? model[key].map(level => level?.effort).filter(value => typeof value === 'string')
      : model[key]))).join('\n');
`;

export const codexCatalogDiscoveryScript = codexModelHelpersScript + String.raw`
const fs = await import('node:fs'), path = await import('node:path');
let models = readCodexCatalog(fs.readFileSync(0, 'utf8'));
if (models === undefined) {
  try {
    const home = process.env.CODEX_HOME || path.join(process.env.HOME || (await import('node:os')).homedir(), '.codex');
    models = readCodexCatalog(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
  } catch { /* No cached catalog. */ }
}
if (models) process.stdout.write(codexCatalogTokens(models));
`;
