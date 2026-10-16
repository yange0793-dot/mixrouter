'use strict';
// 出站 TOML 文档的构造与改写。纯字符串处理:不碰磁盘、不读环境 —— 写盘由调用方
// (mixrouter.js 的 writeCodexConfig)负责,这里只回答"这段 TOML 该长什么样"。
//
// 为什么值得单独一层:这段外科手术有三条互相牵制的规则,混着 fs 调用时很难看出它们是一组。
//   1) 先整体删掉以前写入的 mixr-* section —— 只删自己写的,用户自己的 section 一律不碰
//   2) 顶层 model / model_provider **原位替换**;原文件没有才插到文件最前
//   3) 末尾追加新 section(沿用本机已验证的 bearer-token 模式,不依赖 auth.json)

const { tomlStr, codexTopLevel } = require('./toml');

const MIXR_SECTION_RE = /^\s*\[model_providers\.mixr-/;

// 删掉所有本产品写入过的 section。section 的范围 = 从它的 [头] 到下一个 [头] 之前。
// 返回保留下来的行(数组),不改动任何别的行。
function removeOwnSections(text) {
  const kept = []; let inMixr = false;
  for (const line of String(text || '').split('\n')) {
    if (MIXR_SECTION_RE.test(line)) { inMixr = true; continue; }
    if (inMixr && /^\s*\[/.test(line)) inMixr = false;
    if (!inMixr) kept.push(line);
  }
  return kept;
}

// 把顶层 model / model_provider 换成给定的值。原位替换;原来没有就在**最前**补一行。
// 返回新的行数组,以及两个键原本存不存在(调用方不需要,测试要看到"补了没补")。
//
// \s* 不能省:原文件带合法缩进的 `  model = "x"` 配 ^model 是匹配不上的,那样会走到下面的
// head 追加一条新键、旧键原样留着 —— TOML 重复键,输出直接 `Cannot overwrite a value`,
// 客户端再也读不出配置(切换还返回成功)。
function setTopLevel(kept, { section, model, keepModel }) {
  let sawSection = false, hasModel = false, hasProvider = false, currentModel = '';
  let out = kept.map(line => {
    if (/^\s*\[/.test(line)) sawSection = true;
    if (!sawSection && /^\s*model\s*=/.test(line)) {
      hasModel = true;
      currentModel = (line.match(/=\s*"([^"]*)"/) || [])[1] || '';
      // 路由模式不改动顶层模型名 —— 路由规则就是按它匹配的
      return `model = ${tomlStr(keepModel && currentModel ? currentModel : model)}`;
    }
    if (!sawSection && /^\s*model_provider\s*=/.test(line)) { hasProvider = true; return `model_provider = ${tomlStr(section)}`; }
    return line;
  });
  const head = [];
  if (!hasModel) head.push(`model = ${tomlStr(model)}`);
  if (!hasProvider) head.push(`model_provider = ${tomlStr(section)}`);
  if (head.length) out = head.concat(out);
  return { lines: out, hasModel, hasProvider };
}

// 一个 provider section 的行。wire_api 缺省 responses(Codex 侧渠道的默认协议)。
function providerSection({ section, name, base_url, api_key, wire_api }) {
  return ['', `[model_providers.${section}]`,
    `name = ${tomlStr(name)}`,
    `base_url = ${tomlStr(base_url)}`,
    `wire_api = ${tomlStr(wire_api || 'responses')}`,
    'requires_openai_auth = false',
    `experimental_bearer_token = ${tomlStr(api_key)}`];
}

// 旧签名。保留它是因为真正在使用它的是 mixrouter.js 的 writeCodexConfig,而它把
// CODEX_CONFIG 与 backupFile 一起接在装配点上——这里只做文档构造,不再自己写盘。
const buildCodexConfig = ({ section, name, base_url, api_key, wire_api }) =>
  providerSection({ section, name, base_url, api_key, wire_api });

module.exports = { MIXR_SECTION_RE, removeOwnSections, setTopLevel, providerSection, buildCodexConfig, tomlStr, codexTopLevel };
