'use strict';
// 端点识别:路径 → 协议组(claude/codex)与端点种类,以及协议到上游路径的换算。
// 纯查表函数,不持有任何状态,便于单测。

const ENDPOINTS = [
  { re: /^\/pi\/v1\/messages\/?$/, client: 'pi', app: 'claude', kind: 'messages', path: '/v1/messages' },
  { re: /^\/pi\/v1\/messages\/count_tokens\/?$/, client: 'pi', app: 'claude', kind: 'count_tokens', path: '/v1/messages/count_tokens' },
  { re: /^\/v1\/messages\/?$/, app: 'claude', kind: 'messages', path: '/v1/messages' },
  { re: /^\/v1\/messages\/count_tokens\/?$/, app: 'claude', kind: 'count_tokens', path: '/v1/messages/count_tokens' },
  { re: /^\/v1\/responses\/?$/, app: 'codex', kind: 'responses', path: '/v1/responses' },
  { re: /^\/v1\/responses\/compact\/?$/, app: 'codex', kind: 'responses/compact', path: '/v1/responses/compact' },
  { re: /^\/v1\/chat\/completions\/?$/, app: 'codex', kind: 'chat/completions', path: '/v1/chat/completions' },
];

// Gemini 原生端点:模型名在路径里(`/v1beta/models/<model>:<method>`),body 里没有 model 字段。
// 识别时把模型名与方法一并带回,入口会把它补进 body.model,好让路由、会话与日志走同一套解析。
// 渠道仍是 Claude 组(`/v1beta` 端点的模型就登记在那一组),wire 由端点决定,不看渠道的 wire_api。
// 模型段可能带 `models/` 前缀(agy 用 customModels 的 label 选模型时发的是
// `gemini-api:///models/<id>`,落到路径上就是 /v1beta/models/models/<id>:...),两种都收。
const GEMINI_PATH = /^\/v1beta\/models\/((?:models\/)?[^/:]+):(generateContent|streamGenerateContent|countTokens)\/?$/;

// 只保留 Gemini 自己的查询参数(alt=sse 决定流式返回);客户端带来的 key 不转发,
// 上游凭据一律用渠道配置里的 Key。
function geminiSearch(search) {
  if (!search) return '';
  const params = new URLSearchParams(search);
  params.delete('key');
  return params.toString();
}

function classifyProxyRequest(req) {
  const raw = String((req && req.url) || '');
  const cut = raw.indexOf('?');
  const p = cut >= 0 ? raw.slice(0, cut) : raw;
  const search = cut >= 0 ? raw.slice(cut + 1) : '';
  const gemini = GEMINI_PATH.exec(p);
  if (gemini) {
    let model = gemini[1];
    try { model = decodeURIComponent(model); } catch {}
    model = model.replace(/^models\//, '');
    return {
      app: 'gemini', kind: `gemini/${gemini[2]}`, method: gemini[2], model, search: geminiSearch(search),
      path: `/v1beta/models/${model}:${gemini[2]}`,
    };
  }
  for (const e of ENDPOINTS) if (e.re.test(p)) return e;
  return null;
}

// 本渠道对这次请求该说哪种协议:Claude 组默认 Anthropic,标了 wire_api='responses' 或
// 'chat' 的渠道(只挂 Codex/OpenAI 型通道的模型,如 anyrouter 的 gpt-6-astra、tokenrhythm
// 的 glm-5.3-flash)由代理现场翻译;Codex 组按渠道的 wire_api(都是 responses:原样转发;
// chat:只开 completions 的网关,由代理现场翻译)
const wireOf = (provider, app) => app === 'gemini' ? 'gemini' : app === 'claude'
  ? ((provider && ['responses', 'chat', 'gemini'].includes(provider.wire_api)) ? provider.wire_api : 'anthropic')
  : ((provider && provider.wire_api === 'chat') ? 'chat' : 'responses');

// Gemini 上游路径按**落点模型**重拼(渠道可以把模型名改写成别的),方法沿用客户端那一个。
const geminiUpstreamPath = (model, ep) => {
  const name = String(model || '').replace(/^models\//, '');
  const method = ep.method || 'streamGenerateContent';
  const search = ep.search || (method === 'streamGenerateContent' ? 'alt=sse' : '');
  return `/v1beta/models/${encodeURIComponent(name)}:${method}` + (search ? `?${search}` : '');
};

const upstreamPathOf = (wire, ep) => wire === 'gemini' ? geminiUpstreamPath(ep.model, ep)
  : wire === 'anthropic' ? ep.path : (wire === 'chat' ? '/v1/chat/completions' : ep.kind === 'responses/compact' ? ep.path : '/v1/responses');

// Channel bases may already end in /v1. Keep custom prefixes, append the version once.
const joinUpstreamPath = (pathname, endpoint) => pathname.replace(/\/+$/, '')
  .replace(endpoint.startsWith('/v1beta/') ? /\/v1(?:beta)?$/ : /\/v1$/, '') + endpoint;

module.exports = { ENDPOINTS, classifyProxyRequest, wireOf, upstreamPathOf, geminiUpstreamPath, joinUpstreamPath };
