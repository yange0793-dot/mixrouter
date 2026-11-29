'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJsonAtomic, writeFileAtomic } = require('../atomic-write');
const { backupFile } = require('../config-backup');
const { isJsonRequest } = require('../http/local-access');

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

function createPiClient({ env = process.env, home = os.homedir(), routerURL, routerToken }) {
  const directory = env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
  const modelsFile = path.join(directory, 'models.json');
  const settingsFile = path.join(directory, 'settings.json');
  const baseUrl = routerURL.replace(/\/+$/, '') + '/pi';

  function read() {
    const models = readDocument(modelsFile), settings = readDocument(settingsFile);
    const provider = models.doc.providers?.mixrouter;
    const choices = isObject(provider) && Array.isArray(provider.models)
      ? provider.models.filter(model => isObject(model) && typeof model.id === 'string' && model.id)
      : [];
    const revision = crypto.createHash('sha256').update(JSON.stringify([models.text, settings.text])).digest('hex');
    return { models, settings, provider, choices, revision };
  }

  function describe(current) {
    const { models, settings, provider, choices, revision } = current;
    const selected = settings.doc.defaultProvider === 'mixrouter' ? settings.doc.defaultModel || '' : '';
    const compatible = provider?.api === 'anthropic-messages'
      && choices.every(model => (!model.api || model.api === 'anthropic-messages') && !model.baseUrl);
    return {
      status: !models.text ? 'missing' : choices.length && compatible ? 'ready' : 'unavailable',
      config_path: modelsFile, settings_path: settingsFile, base_url: baseUrl,
      connected: compatible && provider?.baseUrl?.replace(/\/+$/, '') === baseUrl
        && choices.some(model => model.id === selected),
      selected, models: choices.map(model => ({ id: model.id, name: model.name || model.id })),
      revision,
      ...(!choices.length ? { error: 'Pi 尚未导入 MixRouter 模型' }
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
    if (before.status !== 'ready') throw fail(400, before.error);
    if (!current.choices.some(model => model.id === input.model)) throw fail(400, '请选择已导入 Pi 的 MixRouter 模型');
    const models = { ...current.models.doc, providers: { ...current.models.doc.providers,
      mixrouter: { ...current.provider, baseUrl, apiKey: routerToken } } };
    const settings = { ...current.settings.doc, defaultProvider: 'mixrouter', defaultModel: input.model };
    const warnings = [];
    backupFile(modelsFile, { onWarn: message => warnings.push(message) });
    backupFile(settingsFile, { onWarn: message => warnings.push(message) });
    // Both documents form one client selection. Restore the catalog if the
    // settings write fails, so a failed save does not silently move the endpoint.
    writeJsonAtomic(modelsFile, models);
    try { writeJsonAtomic(settingsFile, settings); }
    catch (error) {
      writeFileAtomic(modelsFile, current.models.text);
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
