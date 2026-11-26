'use strict';
const compactLib = require('../routing/compact');
const { invalid, isObject } = require('../validation');
const { registeredModels } = require('../routing/resolve');
const { canBindSession, sessionBindingProvider } = require('../routing/session-binding');
const { hasCtlChar } = require('../routing/headers');
const { resolveKey, activeKeyId } = require('../routing/keys');

function normalizeSessionBinding(value, providers) {
  if (value === null) return null;
  if (!isObject(value) || Object.keys(value).some(key => !['provider', 'key_id'].includes(key)))
    throw invalid('binding 必须为 null 或 {provider, key_id?}');
  if (typeof value.provider !== 'string' || !value.provider.trim() || hasCtlChar(value.provider))
    throw invalid('binding.provider 必须是非空渠道 ID');
  if (value.key_id !== undefined && typeof value.key_id !== 'string')
    throw invalid('binding.key_id 必须是字符串');
  const provider = sessionBindingProvider(providers, value.provider);
  if (!provider || provider.enabled === false) throw invalid('所选渠道不存在、重复或已停用');
  if (!registeredModels(provider).length) throw invalid('所选渠道没有登记模型，不能绑定会话');
  const binding = { provider: provider.id, key_id: value.key_id || '' };
  if (binding.key_id && !resolveKey(provider, binding.key_id))
    throw invalid('所选 Key 不存在、重复、已停用或不可用');
  if (!binding.key_id && !resolveKey(provider, activeKeyId(provider)))
    throw invalid('所选渠道当前没有可用 Key');
  return binding;
}
function createRoutingApi(deps) {
  const {
    getStore, getRoutes, setRoutes, getSlotMap, getSess, configureClaudeSplit, sessionList,
    mutateSessions, saveRoutes, compactWindow,
    slotsPublic, validateSlotPut, commitSlotUpdate, storeOf,
  } = deps;

  return async function handle({ req, res, url, readObject, send, sendErr }) {
    const p = url.pathname;
    if (!(p.startsWith('/api/sessions') || p.startsWith('/api/compact') || p === '/api/routes' || p === '/api/claude/split' || p === '/api/slots')) return false;
    await (async () => {
      if (req.method === 'GET' && p === '/api/sessions') {
        return send(200, { binding_capability: getSess().bindingCapability || '', sessions: sessionList() });
      }
      if (req.method === 'DELETE' && p === '/api/sessions') {
        try { mutateSessions(() => getSess().sessions.clear()); }
        catch (e) { return sendErr(e.statusCode || 500, e.message); }
        return send(200, { ok: true, cleared: true });
      }
      const bindingMatch = p.match(/^\/api\/sessions\/([^/]+)\/binding$/);
      if (req.method === 'PUT' && bindingMatch) {
        let key;
        try { key = decodeURIComponent(bindingMatch[1]); }
        catch { return sendErr(400, '会话键编码无效'); }
        const row = getSess().sessions.get(key);
        if (!row) return sendErr(404, '会话不存在(可能已过期)');
        const app = row.app || 'claude';
        if (!canBindSession(key, app))
          return sendErr(400, '此会话没有可靠的客户端会话 ID，不能固定渠道或 Key');
        try {
          const input = await readObject();
          if (!Object.hasOwn(input, 'binding')) return sendErr(400, '必须提供 binding (配置对象或 null 以恢复继承)');
          const binding = normalizeSessionBinding(input.binding, storeOf(app));
          const saved = getSess().setBinding(key, binding);
          return send(200, { ok: true, binding: saved });
        } catch (error) { return sendErr(error.statusCode || 400, error.message); }
      }
      const ms = p.match(/^\/api\/sessions\/([^/]+)$/);
      if (req.method === 'DELETE' && ms) {
        let key;
        try { key = decodeURIComponent(ms[1]); }
        catch { return sendErr(400, '会话键编码无效'); }
        if (!getSess().sessions.has(key)) return sendErr(404, '会话不存在(可能已过期)');
        try { mutateSessions(() => getSess().sessions.delete(key)); }
        catch (e) { return sendErr(e.statusCode || 500, e.message); }
        return send(200, { ok: true });
      }

      if (req.method === 'GET' && p === '/api/compact/window') {
        const q = url.searchParams;
        return send(200, { window: compactWindow.get({ scope: q.get('scope') || 'global', project: q.get('project') || '' }) });
      }
      if (req.method === 'POST' && p === '/api/compact/window') {
        return send(200, { ok: true, ...compactWindow.set(await readObject()) });
      }
      if (req.method === 'GET' && p === '/api/compact') {
        const app = url.searchParams.get('app') || 'claude';
        if (!['claude', 'codex'].includes(app)) return sendErr(400, 'app 必须是 claude 或 codex');
        return send(200, { compact: compactLib.compactPublic(getRoutes(), getStore(), app) });
      }
      if (req.method === 'POST' && p === '/api/compact') {
        const input = await readObject();
        const next = compactLib.selectCompact(getRoutes(), getStore(), input);
        saveRoutes(next);
        setRoutes(next); getSess().resetPools();
        return send(200, { ok: true, compact: compactLib.compactPublic(getRoutes(), getStore(), input.app), routes: getRoutes() });
      }

      if (req.method === 'PUT' && p === '/api/routes') {
        await readObject();
        return sendErr(410, '通用路由规则已移除:压缩规则请在「压缩设置」里配置(POST /api/compact)');
      }

      if (req.method === 'POST' && p === '/api/claude/split') {
        try { return send(200, configureClaudeSplit(await readObject())); }
        catch (e) { return sendErr(e.statusCode || 500, e.message); }
      }

      if (req.method === 'GET' && p === '/api/slots') {
        return send(200, { slots: slotsPublic() });
      }
      if (req.method === 'PUT' && p === '/api/slots') {
        const b = await readObject();
        const err = validateSlotPut(b);
        if (err) return sendErr(400, err);
        const next = structuredClone(getSlotMap());
        for (const app of ['claude', 'codex']) {
          const patch = b[app];
          if (!isObject(patch)) continue;
          for (const [name, val] of Object.entries(patch)) {
            if (val === null) { delete next[app][name]; continue; }
            const before = next[app][name] || {};
            const model = val.model === undefined
              ? (before.provider === val.provider ? before.model : '') : val.model.trim();
            const slot = { provider: val.provider };
            if (app === 'claude' || model) slot.model = model || '';
            const drop = val.dropTools === undefined ? before.dropTools
              : val.dropTools.map(x => x.trim()).filter(Boolean);
            if (drop && drop.length) slot.dropTools = drop;
            const pool = val.pool === undefined ? before.pool : val.pool;
            if (Array.isArray(pool) && pool.length) {
              slot.pool = pool.map(x => (typeof x === 'string' ? { provider: x } : { ...x }));
            }
            const strat = val.strategy === undefined ? before.strategy : val.strategy;
            if (strat && slot.pool) slot.strategy = strat;
            next[app][name] = slot;
          }
        }
        try { return send(200, commitSlotUpdate(next, b.codex !== undefined)); }
        catch (e) { return sendErr(e.statusCode || 500, '写入槽位失败: ' + e.message); }
      }


      sendErr(404, 'not found');
    })();
    return true;
  };
}

module.exports = { createRoutingApi };
