'use strict';
const fs = require('node:fs');
const { writeJsonAtomic } = require('../atomic-write');
const { normalizeRule } = require('../routing/rules');
const { compactKind } = require('../routing/compact-signature');
const { normalizeSlotsFile } = require('../routing/slots');

function readConfig(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw new Error(`${file} 不是有效的 JSON，未加载或覆盖配置；请修复文件或恢复备份`); }
}

function loadConfiguration({ PROVIDERS_FILE, ROUTES_FILE, SLOTS_FILE }) {
  const raw = readConfig(PROVIDERS_FILE, null);
  if (raw !== null && !Array.isArray(raw) && (typeof raw !== 'object'
      || ['claude', 'codex'].some(app => raw[app] !== undefined && !Array.isArray(raw[app])))) {
    throw new Error('providers.json 的渠道组必须是数组，未加载或覆盖配置');
  }
  const rules = readConfig(ROUTES_FILE, { rules: [] });
  if (!rules || typeof rules !== 'object' || (rules.rules !== undefined && !Array.isArray(rules.rules)))
    throw new Error('routes.json 的 rules 必须是数组，未加载或覆盖配置');
  const normalized = (rules.rules || []).map(rule => normalizeRule(rule, { preserveInvalidPin: true }));
  // 旧版 Codex 共用 Claude 全局压缩。升级时保留原落点,随后两组各自保存。
  if (!normalized.some(rule => compactKind(rule) && rule.app === 'codex')) {
    for (const rule of [...normalized]) {
      if (compactKind(rule) !== 'global' || rule.provider_app) continue;
      let id = rule.id + '-codex';
      while (normalized.some(item => item.id === id)) id += '-new';
      normalized.push({ ...structuredClone(rule), id, app: 'codex', provider_app: 'claude' });
    }
  }
  return {
    store: Array.isArray(raw) ? { claude: raw, codex: [] } : { claude: raw?.claude || [], codex: raw?.codex || [] },
    current: { claude: raw?.current?.claude || null, codex: raw?.current?.codex || null },
    routes: { rules: normalized },
    slotMap: normalizeSlotsFile(readConfig(SLOTS_FILE, null)),
  };
}

const providersDocument = (store, current) => ({ version: 2, current, claude: store.claude, codex: store.codex });
const slotsDocument = slots => ({ version: 1, claude: slots.claude, codex: slots.codex });

function createRepository({ files, state, syncCodex }) {
  let warnings = [];
  const saveStore = () => {
    warnings = [];
    writeJsonAtomic(files.PROVIDERS_FILE, providersDocument(state.store, state.current), {
      backup: true,
      onWarn: message => { console.warn(`[mixrouter] ${message}`); warnings.push(message); },
    });
  };
  const saveRoutes = (value = state.routes) => writeJsonAtomic(files.ROUTES_FILE, value);
  const saveSlots = () => writeJsonAtomic(files.SLOTS_FILE, slotsDocument(state.slotMap));
  const drainStoreWarnings = () => {
    const result = warnings.length ? warnings : undefined;
    warnings = [];
    return result;
  };
  function withStoreRollback(mutate, { syncCodex: synchronize = false, speedProvider } = {}) {
    const before = structuredClone({ ...state.store, current: state.current });
    try {
      mutate();
      if (synchronize || speedProvider) return syncCodex(saveStore, speedProvider);
      return saveStore();
    } catch (error) {
      Object.assign(state.store, { claude: before.claude, codex: before.codex });
      state.current = before.current;
      throw error;
    }
  }
  function applyClientSwitch(app, write, value) {
    const before = { ...state.current };
    state.current[app] = value;
    try { saveStore(); }
    catch (error) {
      state.current = before;
      throw Object.assign(new Error('写入渠道库失败: ' + error.message), { statusCode: 500 });
    }
    const storeWarnings = drainStoreWarnings();
    try {
      const client = write() || {};
      return { ...client, warnings: [...(storeWarnings || []), ...(client.warnings || [])] };
    } catch (error) {
      state.current = before;
      try { saveStore(); }
      catch (rollback) {
        throw Object.assign(new Error(`写入客户端配置失败: ${error.message};回退渠道库也失败: ${rollback.message} —— 盘上已不一致,请检查 providers.json`), { statusCode: 500 });
      }
      const statusCode = error.statusCode || 500;
      throw Object.assign(new Error(statusCode < 500 ? error.message : '写入客户端配置失败: ' + error.message), { statusCode });
    }
  }
  return { saveStore, saveRoutes, saveSlots, withStoreRollback, applyClientSwitch, drainStoreWarnings,
    setStoreWarnings: value => { warnings = value; } };
}

module.exports = { readConfig, loadConfiguration, createRepository, providersDocument, slotsDocument };
