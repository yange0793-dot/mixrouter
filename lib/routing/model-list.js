'use strict';
const { normalizeModel, registeredModels, channelPrefixes } = require('./resolve');
const { slotAlias } = require('./slots');
const { inputModalities } = require('../model-modalities');

function listCodexModels(providers, slots, resolveSlot) {
  const seen = new Set(), data = [];
  const add = (id, owner) => {
    const k = id + '\u0000' + owner;
    if (!id || seen.has(k)) return;
    seen.add(k);
    data.push({ id, object: 'model', owned_by: owner, input_modalities: inputModalities() });
  };
  // 同一模型被多个渠道登记时,裸名在精确模型阶段必然 409。清单里改为按渠道前缀列出,
  // 前缀用 lib/routing/resolve.js 的同一套判据(slug → 归一化显示名 → 渠道 id),
  // 客户端从清单里选什么,发回来就能被前缀层原样命中。
  const group = providers.filter(p => p && p.enabled !== false);
  const prefixOf = channelPrefixes(group);
  const inventory = group.map(p => [p, registeredModels(p)]);
  const owners = new Map();
  for (const [p, models] of inventory) {
    for (const model of models) {
      const key = normalizeModel(model);
      if (!key) continue;
      if (!owners.has(key)) owners.set(key, new Set());
      owners.get(key).add(p);
    }
  }
  const addModel = (p, model) => {
    const shared = owners.get(normalizeModel(model))?.size > 1;
    add(shared ? `${prefixOf.get(p.id) || p.id}/${model}` : model, p.name);
  };
  for (const [p, models] of inventory) for (const model of models) addModel(p, model);
  for (const [name, s] of Object.entries(slots || {})) {
    if (!s || !s.provider) continue;
    const alias = slotAlias('codex', name);
    add(alias, 'slot:' + name);
    const resolved = resolveSlot('codex', alias);
    if (resolved?.provider && resolved.provider.enabled !== false && resolved.model)
      addModel(resolved.provider, resolved.model);
  }
  return { object: 'list', data };
}

module.exports = { listCodexModels };
