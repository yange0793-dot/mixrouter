'use strict';
const { channelPrefixes, matchProviderPrefix, registeredModels, normalizeModel } = require('../routing/resolve');

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function thinkingLevels(model) {
  if (!model.reasoning) return ['off'];
  return THINKING_LEVELS.filter(level => model.thinkingLevelMap?.[level] !== null
    && (!['xhigh', 'max'].includes(level) || typeof model.thinkingLevelMap?.[level] === 'string'));
}

function buildPiCatalog(providers, slots, imported, archive = []) {
  const enabled = providers.filter(provider => provider.enabled !== false);
  const prefixes = channelPrefixes(enabled);
  const existing = imported.filter(model => model && typeof model.id === 'string');
  const entries = [];
  const saved = [];
  const literalModels = new Set(providers.flatMap(registeredModels).map(normalizeModel));
  const modelFor = (id, model) => {
    const slash = model.id.indexOf('/');
    const matches = slash > 0 ? matchProviderPrefix(providers, model.id.slice(0, slash)) : [];
    return matches.length === 1 && matches[0].id === id
      ? model.id.slice(slash + 1) : null;
  };
  const add = (id, name, provider, model, previous, slot = '') => {
    const metadata = previous ? { ...previous } : {};
    const definition = { ...metadata, id, name };
    saved.push({ provider: provider.id, model, slot, definition });
    if (provider.enabled !== false) entries.push({ definition, choice: {
      id, name, provider_id: provider.id, model, slot,
      thinking_levels: thinkingLevels(definition),
    } });
  };
  for (const slot of slots) {
    const provider = providers.find(item => item.id === slot.provider);
    if (!provider || !slot.model) continue;
    const cached = archive.find(row => row.provider === provider.id && row.model === slot.model && row.slot === slot.name);
    add(slot.alias, `模型槽位 · ${slot.name}`, provider, slot.model,
      existing.find(model => model.id === slot.alias) || cached?.definition, slot.name);
  }
  for (const provider of providers) {
    for (const model of registeredModels(provider)) {
      // Keep an imported route ID only while the resolver still maps it uniquely
      // to this provider and model. Newly added channels use the same prefix rule.
      const previous = existing.find(entry => {
        const target = modelFor(provider.id, entry);
        return target === model;
      });
      const cached = archive.find(row => row.provider === provider.id && row.model === model && !row.slot);
      const candidates = [previous?.id, `${prefixes.get(provider.id) || provider.id}/${model}`, `${provider.id}/${model}`];
      // Literal registered names take precedence over namespaces in the router.
      // Never publish a route ID that would resolve through that earlier stage.
      const id = candidates.find(candidate => candidate && !literalModels.has(normalizeModel(candidate)));
      if (!id) throw Object.assign(new Error(`渠道 ${provider.name || provider.id} 的模型路由名称冲突，请修改登记模型或渠道标识`), { statusCode: 409 });
      add(id, `${provider.name || provider.id} · ${model}`, provider, model, previous || cached?.definition);
    }
  }
  return { entries, archive: saved };
}

module.exports = { buildPiCatalog, THINKING_LEVELS };
