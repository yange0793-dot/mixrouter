'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { inputModalities } = require('./model-modalities');

function invalid(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

// TOML 基本字符串。JSON 的转义集与 TOML 语义一致(\b \f \n \r \t \" \\ \uXXXX),
// 所以直接用 JSON.stringify —— 旧实现只手写转义 \ 和 ",遇到换行会吐出
// `x = "a<换行>b"` 这种非法 TOML,等于把损坏的配置写进客户端。
//
// 唯一的例外是 U+007F(DEL):TOML 1.0 要求控制字符里含 DEL 也必须转义,而 JSON 允许
// 原样输出。这行补掉它 —— 顺带也让写入侧与 restore.js 的 validateToml 对齐:后者按
// TOML 规则拒绝含裸 DEL 的文本,不补的话自己写出去的备份会过不了自己的校验。
const quote = value => JSON.stringify(String(value ?? '')).replace(/\u007f/g, '\\u007f');
const revision = text => crypto.createHash('sha256').update(text).digest('hex');
const keyOf = parts => JSON.stringify(parts);
// 「哪些 section 是本产品写的」只有这一处判定:patch 的清理与旧 removeOwnSections 都用它。
const MIXR_SECTION_PREFIX = 'mixr-';
const MIXR_SECTION_RE = /^\s*\[model_providers\.mixr-/;
const nativeClient = ua => /^codex(?:(?:_cli_rs|_exec|_desktop|-tui)?\/| )/i.test(ua || '');

function splitKey(source) {
  const parts = [];
  const pattern = /\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*(\.|$)/gy;
  let offset = 0;
  while (offset < source.length) {
    pattern.lastIndex = offset;
    const match = pattern.exec(source);
    if (!match) throw invalid('Codex TOML 包含无法安全编辑的键');
    parts.push(match[1][0] === '"' ? JSON.parse(match[1]) : match[1][0] === "'" ? match[1].slice(1, -1) : match[1]);
    offset = pattern.lastIndex;
  }
  return parts;
}

function scalar(source) {
  const value = source.trim();
  if (value.startsWith('"""') || value.startsWith("'''")) return undefined;
  const string = value.match(/^("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
  if (string) {
    if (string[1][0] === "'") return string[1].slice(1, -1);
    try { return JSON.parse(string[1].replace(/\\U([0-9a-fA-F]{8})/g, (_, hex) => JSON.stringify(String.fromCodePoint(parseInt(hex, 16))).slice(1, -1))); }
    catch { throw invalid('Codex TOML 字符串转义无效'); }
  }
  const bare = value.split('#')[0].trim();
  if (bare === 'true' || bare === 'false') return bare === 'true';
  if (/^[+-]?\d[\d_]*$/.test(bare)) return Number(bare.replace(/_/g, ''));
  if (/^["']/.test(value)) throw invalid('Codex TOML 字符串未闭合');
  if (/^[\[{]/.test(bare) || /^[+-]?(?:\d[\d_.eE+-]*|0[xob][0-9a-fA-F_]+|inf|nan)$/.test(bare) || /^\d{4}-\d{2}-\d{2}/.test(bare) || /^\d{2}:\d{2}:\d{2}/.test(bare)) return undefined;
  throw invalid('Codex TOML 包含无效的值，未写入');
}

function parse(text) {
  const raw = String(text || '');
  // TOML 1.0 允许 CRLF。按 \n 切完保留的 \r 会让赋值正则(非多行 $)整行失配,
  // 导致合法的 Windows 配置被当成「无法安全解析」而整份拒绝。解析时去掉 \r,
  // 写回时按原文件的换行风格拼回去。
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const values = new Map();
  const entries = [];
  const sections = [];
  let section = [], multiline = '', depth = 0;
  const scan = line => {
    let single = '';
    for (let index = 0; index < line.length; index++) {
      const character = line[index];
      if (multiline) {
        if (line.slice(index, index + 3) === multiline) { multiline = ''; index += 2; }
        else if (multiline === '"""' && character === '\\') index++;
        continue;
      }
      if (single) {
        if (single === '"' && character === '\\') index++;
        else if (character === single) single = '';
        continue;
      }
      if (character === '#') break;
      if (line.slice(index, index + 3) === '"""' || line.slice(index, index + 3) === "'''") { multiline = line.slice(index, index + 3); index += 2; }
      else if (character === '"' || character === "'") single = character;
      else if (character === '[' || character === '{') depth++;
      else if (character === ']' || character === '}') depth--;
    }
    if (single || depth < 0) throw invalid('Codex TOML 字符串或括号未闭合');
  };
  for (const [index, line] of lines.entries()) {
    if (!multiline && depth === 0) {
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const header = line.match(/^\s*\[\[?(.*?)\]\]?\s*(?:#.*)?$/);
      if (header) {
        section = splitKey(header[1]);
        sections.push({ parts: section, start: index, array: /^\s*\[\[/.test(line) });
        continue;
      }
      const assignment = line.match(/^\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_. -])+?)\s*=\s*(.*)$/);
      if (!assignment) throw invalid(`Codex TOML 第 ${index + 1} 行无法安全解析，未写入`);
      const parts = [...section, ...splitKey(assignment[1].trim())];
      const key = keyOf(parts);
      const inArray = sections[sections.length - 1]?.array;
      if (values.has(key) && !inArray) throw invalid(`Codex TOML 存在重复键 ${parts.join('.')}`);
      const value = scalar(assignment[2]);
      values.set(key, value);
      entries.push({ parts, index, value });
    }
    scan(line);
  }
  if (multiline || depth) throw invalid('Codex TOML 多行值未闭合，未写入');
  const get = (...parts) => values.get(keyOf(parts));
  return { lines, entries, sections, get, eol };
}

function read(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') text = ''; else throw error; }
  return { text, document: parse(text), revision: revision(text) };
}

function topLevel(text, key) {
  const value = parse(text).get(key);
  return typeof value === 'string' ? value : '';
}

// —— 旧 lib/toml.js 与 lib/codex-toml.js 的薄适配 ——
// 这两个文件里已经没有第二份算法:下面每个函数只做参数与返回形状的转换,解析、改写、
// 转义全部落回本文件上面的 parse/patch/quote。旧名字保留,是因为 mixrouter.js 的导出面
// (test/codex.test.js 的 codexTopLevel、test/helpers.test.js 的 tomlStr)按这些名字取。
//
// removeOwnSections 与 setTopLevel 提供的是「行数组」这层旧形状。本文件的 patch 按文档
// 结构改写,不暴露中间行数组;所以这里把行拼回文本交给 patch,再把结果拆回行 —— 判定
// 「原本有没有这个键」也交给 parse,不再另写一遍正则认法(旧实现会把多行字符串里的
// `model = "x"` 也当成顶层键,现在按文档结构读,不会)。

// 删掉所有本产品写入过的 [model_providers.mixr-*] section,别的一行不碰。
// section 的范围 = 从它的 [头] 到下一个 [头] 之前。
function removeOwnSections(text) {
  const document = parse(text);
  const removals = new Set();
  for (const [index, table] of document.sections.entries()) {
    if (table.parts[0] !== 'model_providers' || !table.parts[1]?.startsWith(MIXR_SECTION_PREFIX)) continue;
    const end = document.sections[index + 1]?.start ?? document.lines.length;
    for (let line = table.start; line < end; line++) removals.add(line);
  }
  return document.lines.filter((line, index) => !removals.has(index));
}

// 顶层 model / model_provider 原位替换;原本没有的补到最前。
// keepModel 时顶层 model 保持原值 —— 路由规则就是按它匹配的。
// 补行的次序是 model 在前、model_provider 在后(patch 按传入对象的键序追加),与旧实现一致。
function setTopLevel(kept, { section, model, keepModel }) {
  const lines = [...kept];
  const text = lines.join('\n');
  const document = parse(text);
  const hasModel = document.get('model') !== undefined;
  const hasProvider = document.get('model_provider') !== undefined;
  const top = {};
  if (!(keepModel && hasModel)) top.model = model;
  top.model_provider = section;
  const out = patch(text, { top }).split('\n');
  // 空输入没有"末尾换行"这回事:patch 追加行的 join 会带出一个尾换行,去掉它才与旧返回逐项一致。
  if (!lines.length && out.at(-1) === '') out.pop();
  return { lines: out, hasModel, hasProvider };
}

// 一个 provider section 的行。wire_api 缺省 responses(Codex 侧渠道的默认协议)。
// 返回的是"这一组行"本身,插到哪里由调用方决定,所以只做构造,不走 patch。
function providerSection({ section, name, base_url, api_key, wire_api }) {
  return ['', `[model_providers.${section}]`,
    `name = ${quote(name)}`,
    `base_url = ${quote(base_url)}`,
    `wire_api = ${quote(wire_api || 'responses')}`,
    'requires_openai_auth = false',
    `experimental_bearer_token = ${quote(api_key)}`];
}

function patch(text, { top = {}, section, provider = {}, tables = [] } = {}) {
  const document = parse(text);
  const replacements = new Map();
  const removals = new Set();
  const additions = [];
  for (const [key, value] of Object.entries(top)) {
    if (value === undefined) continue;
    const existing = document.entries.find(entry => entry.parts.length === 1 && entry.parts[0] === key);
    if (value === null) { if (existing) removals.add(existing.index); continue; }
    if (existing && existing.value === undefined) throw invalid(`不能安全修改多行或复杂值 ${key}`);
    const line = `${key} = ${typeof value === 'string' ? quote(value) : String(value)}`;
    if (existing) { if (existing.value !== value) replacements.set(existing.index, line); }
    else additions.push(line);
  }
  if (section) {
    if (!/^[A-Za-z0-9_-]+$/.test(section)) throw invalid('Codex provider 标识无效');
    const referenced = new Set(document.entries.filter(entry => entry.parts.length > 1 && entry.parts.at(-1) === 'model_provider').map(entry => entry.value));
    for (const [index, table] of document.sections.entries()) {
      if (table.parts[0] !== 'model_providers' || !table.parts[1]?.startsWith(MIXR_SECTION_PREFIX) || table.parts[1] === section || referenced.has(table.parts[1])) continue;
      const end = document.sections[index + 1]?.start ?? document.lines.length;
      for (let line = table.start; line < end; line++) removals.add(line);
    }
    const table = document.sections.find(candidate => candidate.parts.length === 2 && candidate.parts[0] === 'model_providers' && candidate.parts[1] === section);
    const missing = [];
    for (const [key, value] of Object.entries(provider)) {
      const existing = document.entries.find(entry => keyOf(entry.parts) === keyOf(['model_providers', section, key]));
      if (existing && existing.value === undefined) throw invalid(`不能安全修改 provider 多行值 ${key}`);
      const line = `${key} = ${typeof value === 'string' ? quote(value) : String(value)}`;
      if (existing) { if (existing.value !== value) replacements.set(existing.index, line); }
      else missing.push(line);
    }
    if (table) replacements.set(table.start, [document.lines[table.start], ...missing].join(document.eol));
    else additions.push('', `[model_providers.${section}]`, ...missing);
  }
  // 普通表字段(用于 [memories]):只改点名的键,表里其余设置原样保留。
  for (const { parts, values } of tables) {
    if (!Array.isArray(parts) || !parts.length || !parts.every(part => typeof part === 'string' && /^[A-Za-z0-9_-]+$/.test(part)))
      throw invalid('Codex 表标识无效');
    const table = document.sections.find(candidate =>
      !candidate.array && candidate.parts.length === parts.length && keyOf(candidate.parts) === keyOf(parts));
    // `features = { … }` 这种内联表或标量值已经占用了表名:再追加 [features] 段会得到
    // 重复定义,严格 TOML 解析器直接拒绝加载。宁可报错也不写坏配置。
    if (!table && document.entries.some(entry => keyOf(entry.parts) === keyOf(parts)))
      throw invalid(`Codex 配置里的 ${parts.join('.')} 已定义为值，无法安全追加表；请改成 [${parts.join('.')}] 段`);
    // 写成点号键(features.x = true)而没有 [features] 段时,继续用点号键追加;
    // 追加 [features] 段会与已用点号定义的隐式表重复。
    const dotted = !table && document.entries.some(entry =>
      entry.parts.length > parts.length && keyOf(entry.parts.slice(0, parts.length)) === keyOf(parts));
    const missing = [];
    for (const [key, value] of Object.entries(values || {})) {
      if (value === undefined) continue;
      const existing = document.entries.find(entry => keyOf(entry.parts) === keyOf([...parts, key]));
      if (value === null) { if (existing) removals.add(existing.index); continue; }
      if (existing && existing.value === undefined) throw invalid(`不能安全修改 ${parts.join('.')}.${key} 多行值`);
      const field = existing ? document.lines[existing.index].split('=')[0].trimEnd() : key;
      const line = `${field} = ${typeof value === 'string' ? quote(value) : String(value)}`;
      if (existing) { if (existing.value !== value) replacements.set(existing.index, line); }
      else missing.push(line);
    }
    if (!missing.length) continue;
    if (table) replacements.set(table.start, [document.lines[table.start], ...missing].join(document.eol));
    else if (dotted) additions.push('', ...missing.map(line => `${parts.join('.')}.${line}`));
    else additions.push('', `[${parts.join('.')}]`, ...missing);
  }
  const topLines = additions.filter(line => !line.startsWith('['));
  const firstTable = additions.findIndex(line => line.startsWith('['));
  const head = firstTable >= 0 ? additions.slice(0, firstTable - 1) : topLines;
  const tail = firstTable >= 0 ? additions.slice(firstTable - 1) : [];
  const kept = document.lines.flatMap((line, index) => removals.has(index) ? [] : [replacements.get(index) ?? line]);
  const result = [...head, ...kept, ...tail].join(document.eol)
    .replace(/(?:\r?\n){3,}$/, `${document.eol}${document.eol}`);
  parse(result);
  return result;
}

function baseURL(base) {
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalid('Codex base_url 必须是无凭据和查询参数的 HTTP(S) 地址');
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1';
  return url.toString().replace(/\/+$/, '');
}

const catalogCache = new Map();
function catalog(file, document) {
  const configured = document.get('model_catalog_json');
  if (!configured) return { file: '', models: [] };
  if (typeof configured !== 'string') throw invalid('model_catalog_json 必须是路径字符串');
  const catalogFile = path.resolve(path.dirname(file), configured);
  const stat = fs.statSync(catalogFile);
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  const cached = catalogCache.get(catalogFile);
  const raw = cached && cached.stamp === stamp ? cached.raw : JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  if (!cached || cached.stamp !== stamp) catalogCache.set(catalogFile, { stamp, raw });
  if (!raw || !Array.isArray(raw.models)) throw invalid('Codex 模型目录缺少 models 数组');
  return { file: catalogFile, models: raw.models, raw };
}

// 接管前的原始目录被删/移走时用托管副本里保留的原始模型名继续:之前这里直接
// JSON.parse(readFileSync(source)),用户清理旧文件后所有 Codex 同步都抛裸 ENOENT。
function readCatalogSource(sourceFile, fallbackModels) {
  try { return JSON.parse(fs.readFileSync(sourceFile, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { models: fallbackModels.filter(item => !String(item.slug || '').startsWith('mixr-')) };
  }
}

const positiveInteger = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function parseCompactThreshold(value) {
  if (value === null || value === 'auto') return null;
  if (positiveInteger(value)) return value;
  if (typeof value === 'string') {
    const match = /^(\d+)(?:\.(\d+))?([km])?$/i.exec(value);
    if (match && match[0] === value && (!match[2] || match[3])) {
      const scale = match[3]?.toLowerCase() === 'm' ? 6 : match[3] ? 3 : 0;
      const fraction = (match[2] || '').replace(/0+$/, '');
      if (fraction.length <= scale) {
        // 按十进制位拼接,不让浮点乘法把小数或溢出值四舍五入成合法 token 数。
        const digits = (match[1] + fraction.padEnd(scale, '0')).replace(/^0+/, '') || '0';
        const parsed = digits.length <= 16 ? Number(digits) : NaN;
        if (positiveInteger(parsed)) return parsed;
      }
    }
  }
  throw invalid('Codex 自动压缩阈值必须是正安全整数 token 数、k/m 简写或 auto');
}

function compactionState(document, metadata) {
  const warnings = [];
  const has = key => document.entries.some(entry => entry.parts.length === 1 && entry.parts[0] === key);
  const configuredValue = document.get('model_auto_compact_token_limit');
  const configuredValid = !has('model_auto_compact_token_limit') || positiveInteger(configuredValue);
  const configured = positiveInteger(configuredValue) ? configuredValue : null;
  if (!configuredValid) warnings.push('model_auto_compact_token_limit 不是正安全整数；无法确认当前压缩阈值，不视为正常 auto');
  const explicit = has('model_context_window');
  const explicitWindow = document.get('model_context_window');
  const maximum = positiveInteger(metadata?.max_context_window) ? metadata.max_context_window : null;
  const catalogWindow = positiveInteger(metadata?.context_window) ? metadata.context_window : maximum;
  let context = null, contextSource = 'unknown', capped = false;
  if (explicit) {
    if (positiveInteger(explicitWindow)) {
      context = maximum === null ? explicitWindow : Math.min(explicitWindow, maximum);
      contextSource = 'explicit';
      capped = context !== explicitWindow;
      if (capped) warnings.push('model_context_window 超过模型目录最大窗口；窗口按 max_context_window 截断');
    } else warnings.push('model_context_window 不是正安全整数；窗口上限未确认，不以目录默认值掩盖无效配置');
  } else if (catalogWindow !== null) {
    context = catalogWindow;
    contextSource = 'catalog';
  }
  const windowLimit = context === null ? null : Math.floor(context / 10) * 9 + Math.floor((context % 10) * 9 / 10);
  const catalogLimit = positiveInteger(metadata?.auto_compact_token_limit) ? metadata.auto_compact_token_limit : null;
  const defaultLimit = catalogLimit === null ? windowLimit : windowLimit === null ? catalogLimit : Math.min(catalogLimit, windowLimit);
  const selected = configured ?? defaultLimit;
  const effective = !configuredValid ? null : selected === null ? null : windowLimit === null ? selected : Math.min(selected, windowLimit);
  if (configuredValid && selected !== null && effective !== selected) {
    capped = true;
    warnings.push('model_auto_compact_token_limit 超过窗口 90% 上限；有效压缩阈值按该上限截断');
  }
  if (context === null) warnings.push('当前模型窗口上限未确认；已知阈值仅作磁盘配置推算，不猜测模型窗口');
  if (document.get('profile')) warnings.push('仅显示全局默认压缩配置；profile、项目配置或命令行参数可能覆盖，非运行实测');
  return { configured, default_limit: defaultLimit, effective_limit: effective, context_window: context,
    context_source: contextSource, capped, warnings, restart_required: true };
}

function providerSpeedMode(provider) {
  const tiers = provider?.speed_tiers;
  return Array.isArray(tiers) && tiers.includes('ultrafast') ? 'ultrafast'
    : Array.isArray(tiers) && tiers.includes('fast') ? 'fast' : '';
}

function directProviderFor(document, providers, routerURL) {
  const section = document.get('model_provider') || 'openai';
  const value = key => document.get('model_providers', section, key);
  const base = String(value('base_url') || '').replace(/\/+$/, '');
  const token = value('experimental_bearer_token');
  if (!base || !token || base === routerURL || base === routerURL + '/v1' ||
      (value('wire_api') || 'responses') !== 'responses' || value('requires_openai_auth') === true || value('env_key')) return null;
  const candidates = providers.filter(p => {
    if (p.wire_api === 'chat' || token !== p.api_key) return false;
    try { return base === baseURL(p.base_url); } catch { return false; }
  });
  // 同址同 Key 时只有具名的渠道段能区分两张卡，不能取列表里排第一张。
  return candidates.find(p => section === 'mixr-' + p.id) || (candidates.length === 1 ? candidates[0] : null);
}

function state(file, { current, providers, routerURL, routerToken, slots = [] }) {
  try {
    const { text, document, revision: version } = read(file);
    const provider = document.get('model_provider') || 'openai';
    const value = key => document.get('model_providers', provider, key);
    const base = value('base_url') || '';
    const wire = value('wire_api') || 'responses';
    const token = value('experimental_bearer_token');
    const warnings = [];
    const normalizedBase = base.replace(/\/+$/, '');
    const router = [routerURL, routerURL + '/v1'].includes(normalizedBase);
    const selected = providers.find(item => item.id === current);
    // 单条渠道的 base_url 非法(例如带查询串)只该让这一条不参与匹配,
    // 不能把异常抛到外层把整份 Codex 状态打成「读取失败、禁止写入」。
    const baseOf = item => { try { return baseURL(item.base_url); } catch { return ''; } };
    const matches = current === '@router'
      ? router && wire === 'responses' && token === routerToken && value('requires_openai_auth') !== true && !value('env_key')
      : !!selected && wire === 'responses' && normalizedBase === baseOf(selected) && token === selected.api_key
        && value('requires_openai_auth') !== true && !value('env_key');
    // 客户端实际连到哪儿,不靠 current 推断:用户可能手工把配置改成直连某个渠道,
    // 而渠道库里仍记着 @router。判据只认磁盘上的 base_url 与当前生效 Key。
    const directProvider = directProviderFor(document, providers, routerURL);
    const connectionMode = router ? 'router' : base ? 'direct' : 'unconfigured';
    let modelCatalog = { file: '', models: [] };
    try { modelCatalog = catalog(file, document); } catch { warnings.push('本地模型目录无法读取；不会猜测模型能力'); }
    const model = document.get('model') || '';
    const review = document.get('review_model') || '';
    const speedProvider = router ? providers.find(p => p.id === slots.find(s => s.alias === model)?.provider) : directProvider;
    const speed = providerSpeedMode(speedProvider);
    const managed = path.basename(modelCatalog.file) === 'mixrouter-model-catalog.json';
    const metadataFor = alias => {
      const slot = slots.find(item => item.alias === alias);
      const metadata = modelCatalog.models.find(item => item.slug === alias);
      const synchronized = !!metadata && (!slot || !managed || metadata.x_mixrouter?.target === slot.model);
      return { slot, metadata, synchronized };
    };
    const describe = alias => {
      const { slot, metadata, synchronized } = metadataFor(alias);
      const target = modelCatalog.models.find(item => item.slug === slot?.model && item.x_mixrouter?.capabilities_known !== false);
      // 未知落点只注册选择器身份;不能把客户端回落能力当作渠道声明的能力。
      const capability = synchronized && metadata.x_mixrouter?.capabilities_known !== false ? metadata : null;
      return { configured: alias, target: slot?.model || alias, provider: slot?.provider_name || '',
        catalog_match: synchronized, capabilities_known: !!(capability || target), metadata_source: capability?.slug || target?.slug || '',
        context_window: capability?.context_window ?? target?.context_window ?? null,
        reasoning_levels: (capability || target)?.supported_reasoning_levels?.map(item => item.effort) || [],
        wire_api: providers.find(item => item.id === slot?.provider)?.wire_api || '',
        enabled: slot ? slot.enabled : !alias.startsWith('mixr-') };
    };
    const main = describe(model), reviewer = describe(review);
    const actual = metadataFor(model);
    const compaction = compactionState(document, actual.synchronized && actual.metadata.x_mixrouter?.capabilities_known !== false ? actual.metadata : null);
    for (const entry of [main, reviewer]) {
      if (!entry.configured) continue;
      if (entry.configured.startsWith('mixr-') && !entry.catalog_match) warnings.push(`${entry.configured} 未出现在本地模型目录；${entry.metadata_source ? '可同步已知落点的能力' : '落点能力未知，保留 Codex 默认能力'}`);
      else if (entry.configured.startsWith('mixr-') && !entry.capabilities_known) warnings.push(`${entry.configured} 已注册落点身份；模型能力未知，未声明窗口或推理档位`);
      if (!entry.enabled) warnings.push(`${entry.configured} 的渠道已停用或删除`);
      if (entry.wire_api === 'chat') warnings.push(`${entry.configured} 使用 Chat 转换；原生 web_search 和远端压缩不可用，普通函数、MCP 与自定义工具可转换`);
    }
    if (document.get('profile')) warnings.push('配置选择了 profile；本面板显示全局默认值，不覆盖 profile、项目配置或命令行参数');
    if (wire !== 'responses') warnings.push('此 Codex 客户端应使用 Responses 协议；Chat 渠道请通过本地路由转换');
    const memories = Object.fromEntries(['extract_model', 'consolidation_model']
      .map(key => [key, document.get('memories', key) || '']));
    if (directProvider) {
      const registered = new Set([directProvider.model, ...(directProvider.models || [])]);
      for (const [key, model] of Object.entries(memories)) {
        if (model && !registered.has(model))
          warnings.push(`memories.${key} 使用 ${model}，当前直连渠道未登记此模型；后台记忆请求可能失败`);
      }
    }
    const effort = document.get('model_reasoning_effort') || '';
    if (effort && main.reasoning_levels.length && !main.reasoning_levels.includes(effort)) warnings.push(`当前落点的本地目录未声明推理档位 ${effort}，不会自动降档`);
    return { provider, model, review_model: review, base_url: base, wire_api: wire, router, match: matches,
      connection_mode: connectionMode, direct_provider_id: directProvider?.id || '',
      direct_provider_name: directProvider?.name || '', service_tier: speed,
      fast_mode: !!speed, ultrafast_mode: speed === 'ultrafast',
      config_path: file, revision: version, model_reasoning_effort: effort,
      model_context_window: document.get('model_context_window') ?? null,
      model_auto_compact_token_limit: document.get('model_auto_compact_token_limit') ?? null,
      model_catalog_json: document.get('model_catalog_json') || '', main, reviewer, memories, compaction, warnings,
      model_options: [...new Set([directProvider?.model, ...(directProvider?.models || []), model, review,
        ...modelCatalog.models.filter(item => item.visibility === 'list').map(item => item.slug)]
        .filter(id => typeof id === 'string' && id && !id.startsWith('mixr-')))],
      profile: document.get('profile') || '', config_present: !!text.trim() };
  } catch (error) {
    const compaction = compactionState(parse(''), null);
    compaction.warnings.unshift('配置读取失败；无法确认磁盘上的压缩阈值或窗口');
    return { config_path: file, error: error.message, router: false, match: false, compaction,
      connection_mode: 'unconfigured', direct_provider_id: '', direct_provider_name: '', service_tier: '',
      warnings: ['读取失败时禁止写入，不会以空配置覆盖原文件'] };
  }
}

// Side models that followed the previous main keep following it after a switch.
function followingModels(document, model) {
  const previous = document.get('model');
  const next = typeof model === 'string' ? model : '';
  const follows = value => typeof value === 'string' &&
    (value === previous || (!next.startsWith('mixr-') && value.startsWith('mixr-')));
  const review = document.get('review_model');
  const memories = {};
  for (const key of ['extract_model', 'consolidation_model']) {
    if (follows(document.get('memories', key))) memories[key] = next;
  }
  return { reviewModel: follows(review) ? next : review, memories };
}

// 未知模型不复制其它落点的指令、窗口或推理档位。
// 这些是目录选择器的最低客户端字段,不是上游能力声明。
function unknownModel(slot) {
  return { slug: slot.alias, display_name: slot.model, description: '模型能力未由渠道声明',
    default_reasoning_level: null, supported_reasoning_levels: [], shell_type: 'shell_command',
    visibility: 'list', supported_in_api: true, priority: 0, upgrade: null,
    base_instructions: '', supports_reasoning_summaries: false, support_verbosity: false,
    default_verbosity: null, apply_patch_tool_type: 'freeform', supports_parallel_tool_calls: false,
    truncation_policy: { mode: 'tokens', limit: 10000 }, experimental_supported_tools: [] };
}

function catalogContent(source, models) {
  return JSON.stringify({ ...source, models: models.map(model => ({
    ...model, input_modalities: inputModalities(model.input_modalities),
  })) }, null, 2) + '\n';
}

// 手动声明的速度档:渠道卡片上的闪电写进来,目录生成时只补声明本身,
// 不改窗口、推理档位或其它能力。只注入当前直连卡或该槽位所绑定卡的档位。
const SPEED_TIERS = {
  priority: { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
  ultrafast: { id: 'ultrafast', name: 'Ultrafast', description: 'Ultrafast processing, increased usage' },
};
// 目录可能被反复生成,托管副本里也会保留上一次注入的档位。记录注入前的原始值,
// 关闭声明时才能还原;不能让上一次的声明在下一次生成里“赖着不走”。
function speedBase(entry) {
  const meta = { ...(entry.x_mixrouter || {}) };
  // 能力未知的占位本来就没有源档位:副本里出现的 service_tiers 只可能是旧版本注入的,
  // 不能当成“原始值”记下来,否则关闭后还原成注入值、声明永远撤不掉。
  const injectedOnly = meta.capabilities_known === false;
  const origin = meta.speed_origin;
  if (!origin || typeof origin !== 'object') {
    if (!injectedOnly) return entry;
    const next = { ...entry };
    delete next.service_tiers;
    delete next.additional_speed_tiers;
    delete meta.speed_origin;
    if (Object.keys(meta).length) next.x_mixrouter = meta;
    else delete next.x_mixrouter;
    return next;
  }
  const next = { ...entry };
  if (!injectedOnly && Array.isArray(origin.service_tiers)) next.service_tiers = [...origin.service_tiers];
  else delete next.service_tiers;
  if (!injectedOnly && Array.isArray(origin.additional_speed_tiers)) next.additional_speed_tiers = [...origin.additional_speed_tiers];
  else delete next.additional_speed_tiers;
  delete meta.speed_origin;
  if (Object.keys(meta).length) next.x_mixrouter = meta;
  else delete next.x_mixrouter;
  return next;
}
function withSpeedTiers(entry, declaration) {
  const base = speedBase(entry);
  if (!Array.isArray(declaration) || !declaration.length) return base;
  const wanted = ['priority', ...(declaration.includes('ultrafast') ? ['ultrafast'] : [])];
  const tiers = Array.isArray(base.service_tiers) ? [...base.service_tiers] : [];
  for (const id of wanted) if (!tiers.some(tier => tier && tier.id === id)) tiers.push(SPEED_TIERS[id]);
  const extra = new Set(Array.isArray(base.additional_speed_tiers) ? base.additional_speed_tiers : []);
  extra.add('fast');
  return { ...base, service_tiers: tiers, additional_speed_tiers: [...extra],
    x_mixrouter: { ...(base.x_mixrouter || {}), speed_origin: {
      service_tiers: Array.isArray(base.service_tiers) ? [...base.service_tiers] : null,
      additional_speed_tiers: Array.isArray(base.additional_speed_tiers) ? [...base.additional_speed_tiers] : null,
    } } };
}

function prepareDirectCatalog(file, document, models, tiers) {
  const loaded = catalog(file, document);
  const managed = path.join(path.dirname(file), 'mixrouter-model-catalog.json');
  const sourceFile = path.join(path.dirname(file), 'mixrouter-model-catalog.source.json');
  if (loaded.file !== managed && fs.existsSync(managed) && !fs.existsSync(sourceFile))
    throw invalid('目标模型目录已存在且未由 mixrouter 托管，未覆盖');
  const metadata = loaded.file === managed && fs.existsSync(sourceFile)
    ? JSON.parse(fs.readFileSync(sourceFile, 'utf8')) : { source: loaded.file === managed ? null : loaded.file || null };
  const source = metadata.source && metadata.source !== loaded.file
    ? readCatalogSource(metadata.source, loaded.models) : loaded.raw || { models: [] };
  if (!Array.isArray(source.models)) throw invalid('原始 Codex 模型目录无效，未同步');
  const entries = new Map([...source.models, ...loaded.models]
    .filter(item => !item.slug.startsWith('mixr-')).map(item => {
      // 生成的未知占位不能覆盖后来恢复的能力来源；保留已有的本地指令。
      // 能力来源也接受 auto/<id> 规范名,与下面 visible 循环的回退同口径。
      const declared = item.x_mixrouter?.capabilities_known === false
        && (source.models.find(model => model.slug === item.slug && model.x_mixrouter?.capabilities_known !== false)
          || source.models.find(model => model.slug === `auto/${item.slug}` && model.x_mixrouter?.capabilities_known !== false));
      return [item.slug, declared
        ? { ...declared, slug: item.slug, ...(item.base_instructions ? { base_instructions: item.base_instructions } : {}) } : item];
    }));
  const visible = new Set(models.filter(id => typeof id === 'string' && id && !id.startsWith('mixr-')));
  const unknown = [];
  for (const id of visible) {
    if (entries.has(id)) continue;
    const canonical = entries.get(`auto/${id}`);
    if (canonical && canonical.x_mixrouter?.capabilities_known !== false) {
      entries.set(id, { ...canonical, slug: id });
      continue;
    }
    entries.set(id, { ...unknownModel({ alias: id, model: id }), x_mixrouter: { capabilities_known: false } });
    unknown.push(id);
  }
  return { file: managed, sourceFile, source: metadata.source || null,
    legacyModels: metadata.legacy_models || {}, unknown,
    content: catalogContent(loaded.raw || source, [...entries.values()].map(item => ({
      ...withSpeedTiers(item, visible.has(item.slug) ? tiers : undefined),
      visibility: visible.has(item.slug) ? 'list' : 'hide',
      ...(visible.has(item.slug) ? { supported_in_api: true } : {}),
    }))) };
}

function prepareCatalog(file, document, slots, providers = []) {
  const loaded = catalog(file, document);
  const managed = path.join(path.dirname(file), 'mixrouter-model-catalog.json');
  const sourceFile = path.join(path.dirname(file), 'mixrouter-model-catalog.source.json');
  if (loaded.file !== managed && fs.existsSync(managed) && !fs.existsSync(sourceFile)) throw invalid('目标模型目录已存在且未由 mixrouter 托管，未覆盖');
  let source = loaded.file ? loaded : { file: null, raw: { models: [] }, models: [] };
  let legacyModels = {};
  if (loaded.file === managed) {
    const metadata = fs.existsSync(sourceFile) ? JSON.parse(fs.readFileSync(sourceFile, 'utf8')) : { source: null };
    if (metadata.legacy_models && typeof metadata.legacy_models === 'object' && !Array.isArray(metadata.legacy_models)) legacyModels = { ...metadata.legacy_models };
    const raw = metadata.source ? readCatalogSource(metadata.source, loaded.models)
      : { models: loaded.models.filter(item => !item.slug.startsWith('mixr-')) };
    if (!Array.isArray(raw.models)) throw invalid('原始 Codex 模型目录无效，未同步');
    source = { file: metadata.source, raw, models: raw.models };
  }
  const aliases = [], unknown = [];
  for (const slot of slots.filter(item => item.provider && item.enabled && item.model)) {
    const model = source.models.find(item => item.slug === slot.model && item.x_mixrouter?.capabilities_known !== false)
      || source.models.find(item => item.slug === `auto/${slot.model}` && item.x_mixrouter?.capabilities_known !== false);
    if (!model) unknown.push(slot.alias);
    const entry = withSpeedTiers(model || unknownModel(slot), providers.find(p => p.id === slot.provider)?.speed_tiers);
    aliases.push({ ...entry, slug: slot.alias, display_name: `${slot.model} · ${slot.name}`,
      visibility: 'list', priority: aliases.length,
      x_mixrouter: { ...(entry.x_mixrouter || {}), target: slot.model, capabilities_known: !!model } });
  }
  // 仅记录这份配置曾经使用的精确默认模型,用于仍持有旧默认的原生 Codex 会话。
  // 主/审查旧 ID 相同时只能确定主槽,不猜审查请求身份。
  for (const [key, name] of [['model', 'main'], ['review_model', 'reviewer']]) {
    const value = document.get(key);
    if (typeof value === 'string' && value && !value.startsWith('mixr-') &&
        slots.some(slot => slot.name === name) && !Object.hasOwn(legacyModels, value)) legacyModels[value] = 'mixr-' + name;
  }
  // 只留最近 32 个精确默认 ID;不记录会话、凭据或请求正文。
  legacyModels = Object.fromEntries(Object.entries(legacyModels).filter(([id, alias]) => id && /^mixr-(main|reviewer)$/.test(alias)).slice(-32));
  const names = new Set(aliases.map(item => item.slug));
  return { file: managed, sourceFile, source: source.file, legacyModels, unknown,
    content: catalogContent(source.raw, [...source.models.filter(item => !names.has(item.slug))
      .map(item => ({ ...speedBase(item), visibility: 'hide' })), ...aliases]) };
}

module.exports = { quote, revision, parse, read, topLevel, patch, baseURL, state, directProviderFor, providerSpeedMode, prepareCatalog, prepareDirectCatalog, followingModels, invalid, nativeClient,
  parseCompactThreshold, compactionState, MIXR_SECTION_RE, removeOwnSections, setTopLevel, providerSection };
