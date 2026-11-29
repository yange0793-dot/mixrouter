'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJsonAtomic, writeFileAtomic } = require('../atomic-write');
const { backupFile } = require('../config-backup');
const { isJsonRequest } = require('../http/local-access');
const { buildPiCatalog, THINKING_LEVELS } = require('./pi-catalog');

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function readDocument(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    let doc;
    try { doc = JSON.parse(text); } catch { throw fail(400, `${path.basename(file)} 不是合法 JSON`); }
    if (!isObject(doc)) throw fail(400, `${path.basename(file)} 必须是 JSON 对象`);
    return { text, doc };
  } catch (error) {
    if (error.code === 'ENOENT') return { text: null, doc: {} };
    if (error.statusCode) throw error;
    throw fail(403, `无法读取 Pi ${path.basename(file)}，未修改配置`);
  }
}

function createPiClient({ env = process.env, home = os.homedir(), routerURL, routerToken, getProviders, getSlots }) {
  const directory = env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
  const modelsFile = path.join(directory, 'models.json');
  const settingsFile = path.join(directory, 'settings.json');
  const baseUrl = routerURL.replace(/\/+$/, '') + '/pi';

  function read() {
    const models = readDocument(modelsFile), settings = readDocument(settingsFile);
    if (models.doc.providers !== undefined && !isObject(models.doc.providers))
      throw fail(400, 'Pi models.json 的 providers 必须是对象，未修改配置');
    const provider = models.doc.providers?.mixrouter;
    if (provider !== undefined && (!isObject(provider)
      || (provider.models !== undefined && !Array.isArray(provider.models))))
      throw fail(400, 'Pi 的 MixRouter 模型配置格式无效，未修改配置');
    const imported = isObject(provider) && Array.isArray(provider.models)
      ? provider.models.filter(model => isObject(model) && typeof model.id === 'string' && model.id)
      : [];
    const savedCatalog = models.doc.x_mixrouter?.pi_catalog;
    const catalog = buildPiCatalog(getProviders(), getSlots(), imported, Array.isArray(savedCatalog) ? savedCatalog : []);
    const choices = catalog.entries.map(entry => entry.choice);
    const definitions = catalog.entries.map(entry => entry.definition);
    const revision = crypto.createHash('sha256')
      .update(JSON.stringify([models.text, settings.text, catalog])).digest('hex');
    const compatible = !provider || provider.api === 'anthropic-messages'
      && imported.every(model => (!model.api || model.api === 'anthropic-messages') && !model.baseUrl);
    return { models, settings, provider, imported, choices, definitions, compatible, revision, archive: catalog.archive };
  }

  function describe(current) {
    const { models, settings, provider, imported, choices, definitions, compatible, revision } = current;
    const selected = settings.doc.defaultProvider === 'mixrouter' ? settings.doc.defaultModel || '' : '';
    return {
      status: choices.length && compatible ? 'ready' : !models.text ? 'missing' : 'unavailable',
      config_path: modelsFile, settings_path: settingsFile, base_url: baseUrl,
      connected: !!(compatible && provider?.baseUrl?.replace(/\/+$/, '') === baseUrl
        && provider?.apiKey === routerToken && choices.some(model => model.id === selected)
        && imported.some(model => model.id === selected)),
      selected, models: choices,
      thinking_level: settings.doc.modelThinkingLevels?.[`mixrouter/${selected}`] || settings.doc.defaultThinkingLevel || '',
      catalog_changed: JSON.stringify(imported) !== JSON.stringify(definitions),
      revision,
      ...(!choices.length ? { error: '渠道库中没有已启用的模型，请先新建或启用渠道' }
        : !compatible ? { error: 'Pi 的 MixRouter 模型需使用 Anthropic Messages 协议且共享接入地址' } : {}),
    };
  }

  function inspect() {
    try { return describe(read()); }
    catch (error) {
      return { status: 'unavailable', config_path: modelsFile, settings_path: settingsFile,
        base_url: baseUrl, connected: false, selected: '', models: [], revision: null, error: error.message };
    }
  }

  function save(input) {
    const current = read();
    if (input.revision !== current.revision) throw fail(409, 'Pi 配置已变化，请重新读取后保存');
    const before = describe(current);
    if (!current.compatible) throw fail(400, before.error);
    if (input.sync !== undefined && typeof input.sync !== 'boolean') throw fail(400, 'sync 必须是布尔值');
    const syncOnly = input.sync === true;
    if (syncOnly && (input.model !== undefined || input.thinking_level !== undefined))
      throw fail(400, '同步目录不能同时修改默认模型或推理强度');
    if (!syncOnly && !current.choices.some(model => model.id === input.model))
      throw fail(400, '请选择渠道库中已启用的模型');
    if (input.thinking_level !== undefined && !THINKING_LEVELS.includes(input.thinking_level))
      throw fail(400, '推理强度无效');
    const choice = current.choices.find(model => model.id === input.model);
    if (input.thinking_level && !choice.thinking_levels.includes(input.thinking_level))
      throw fail(400, '此模型不支持所选推理强度');
    const models = { ...current.models.doc,
      x_mixrouter: { ...current.models.doc.x_mixrouter, pi_catalog: current.archive },
      providers: { ...current.models.doc.providers,
      mixrouter: { ...current.provider, api: 'anthropic-messages', baseUrl, apiKey: routerToken,
        models: current.definitions } } };
    const settings = { ...current.settings.doc, defaultProvider: 'mixrouter', defaultModel: input.model,
      ...(input.thinking_level === undefined ? {} : {
        defaultThinkingLevel: input.thinking_level,
        modelThinkingLevels: { ...current.settings.doc.modelThinkingLevels,
          [`mixrouter/${input.model}`]: input.thinking_level },
      }) };
    const warnings = [];
    backupFile(modelsFile, { onWarn: message => warnings.push(message) });
    if (!syncOnly) backupFile(settingsFile, { onWarn: message => warnings.push(message) });
    // Both documents form one client selection. Restore the catalog if the
    // settings write fails, so a failed save does not silently move the endpoint.
    writeJsonAtomic(modelsFile, models);
    try { if (!syncOnly) writeJsonAtomic(settingsFile, settings); }
    catch (error) {
      if (current.models.text === null) fs.unlinkSync(modelsFile);
      else writeFileAtomic(modelsFile, current.models.text);
      throw error;
    }
    return { ...inspect(), warnings };
  }

  async function handler({ req, url, readObject, send, sendErr }) {
    if (url.pathname !== '/api/pi/config') return false;
    if (req.method === 'GET') send(200, inspect());
    else if (req.method === 'POST') {
      if (!isJsonRequest(req)) sendErr(415, 'Content-Type 必须是 application/json');
      else send(200, save(await readObject()));
    } else sendErr(405, 'method not allowed');
    return true;
  }
  return { inspect, save, handler };
}

module.exports = { createPiClient };
