#!/usr/bin/env node
// ============================================================================
// mixrouter v3.2 — 本地模型路由器 + cc-switch 式客户端配置切换
//   :8787  代理端口  Claude 组:/v1/messages、count_tokens(Anthropic 协议)
//                   Codex  组:/v1/responses、/v1/chat/completions(OpenAI 协议)
//   :8788  控制台   渠道(Claude Code / Codex 两组)/ 路由 / 槽位 / 会话 / 日志
// 零依赖,Node >= 18。数据文件:providers.json、routes.json、slots.json、sessions.json
//
// v3 核心:同一个 Agent 的多个对话可以走不同渠道(key)
//   Claude Code 每个对话都带 x-claude-code-session-id(metadata.user_id 里也有),
//   Codex 0.154 每个请求都带 session-id / thread-id 头(body.prompt_cache_key 同值),
//   代理以它为"对话"身份,把渠道池里的成员按会话粘性分配——每个对话锁一个渠道,
//   对话内所有请求(含子代理、count_tokens)始终走同一个,不会中途换 key 打断缓存。
//   Codex 上游若是只开 chat/completions 的网关,代理自动翻译协议(responses ⇄ chat)。
// ============================================================================
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zcodeConfig = require('./lib/zcode-config');
const wireResponses = require('./lib/wire-responses');
const wireChat = require('./lib/wire-chat');
const { upstreamAgent } = require('./lib/upstream-proxy');
const imageRelay = require('./lib/image-relay');
const toolFilter = require('./lib/tool-filter');
const { codeRevision } = require('./lib/runtime-code');
// ---- 路由与会话模块(require 不启动服务)----
const endpoints = require('./lib/routing/endpoints');
const headersLib = require('./lib/routing/headers');
const rulesLib = require('./lib/routing/rules');
const strategyLib = require('./lib/routing/strategy');
const poolLib = require('./lib/routing/pool');
const { createResolver } = require('./lib/routing/resolve');
const { createSessionStore } = require('./lib/routing/sessions');
const identity = require('./lib/session/identity');

const VERSION = '3.5.2';
const ROOT = __dirname;
const CODE_REVISION = codeRevision(ROOT);
// 运行时数据(providers/routes/logs)目录可整体重定向(MIXR_DATA_DIR),测试用,避免碰真实配置
const DATA_DIR = process.env.MIXR_DATA_DIR || ROOT;
const PROXY_PORT = Number(process.env.MIXROUTER_PORT || 8787);
const UI_PORT = Number(process.env.MIXUI_PORT || 8788);
const HOST = '127.0.0.1';
const PROVIDERS_FILE = path.join(DATA_DIR, 'providers.json');
const ROUTES_FILE = path.join(DATA_DIR, 'routes.json');
const LOG_FILE = path.join(DATA_DIR, 'logs', 'requests.jsonl');
const PUBLIC_DIR = path.join(ROOT, 'public');
// 环境变量整数解析:非法值一律回落默认,不让 NaN 渗进后面的比较
// (定义放在 BODY_LIMIT 之前,因为 BODY_LIMIT 自己就要用它)
function envInt(name, fallback, min = 1, max = 2147483647) {
  const raw = process.env[name];
  const value = raw === undefined || raw.trim() === '' ? fallback : Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}
// 请求体上限可用环境变量调小(测试用),默认 64MB。
// 必须走整数校验:这里原先写的是 Number(process.env.MIXR_BODY_LIMIT_MB || 64),
// 传个非数字就得到 NaN,而 `size > NaN` 恒为 false —— 上限静默失效,多大的请求体都照收。
const BODY_LIMIT = envInt('MIXR_BODY_LIMIT_MB', 64, 1, 2048) * 1024 * 1024;
// 判定超限之后还愿意替客户端排空多少字节。排空是为了让 413 真能送达:请求体没收完就结束
// 响应,Node 会直接销毁这条 socket,客户端只看到 ECONNRESET、连错误体都拿不到
// (大请求用例那条偶发 write ECONNRESET 就是这么来的)。但排空不能没上限,
// 否则一个一直灌的客户端能把这条连接占死。取「再收一个 BODY_LIMIT」与 32MB 的较小值。
const BODY_DRAIN_EXTRA = Math.min(BODY_LIMIT, 32 * 1024 * 1024);
// 排空还受**时间**约束。字节预算只在客户端继续发的时候才会被撞到:一个超限之后干脆
// 停住不发的客户端(卡死、半开、或故意吊着),既撞不到预算也等不到 `end`,这条连接就会
// 一直挂到 Node 自己的 requestTimeout(默认 300s)。等一个不会再来的请求体没有意义,
// 到点就把 413 发出去再断开——对卡住的客户端,这与修复前的行为一致,不会更差。0 = 不设时限。
const BODY_DRAIN_MS = envInt('MIXR_BODY_DRAIN_MS', 10000, 0, 600000);
// 排空预算被击穿过的次数(客户端超限之后还在灌,代理不再陪它收)。
// 既是运维信号,也是测试唯一能确切观测的抓手:"413 有没有送到一个还在猛灌的客户端"
// 取决于内核缓冲与解析时序,拿它当断言会偶发红;击穿次数是服务端侧的确定事实。
let bodyDrainAborts = 0;
// 排空超时(客户端超限后停住不发)的次数。与上面同理:这是服务端侧的确定事实,
// 客户端那边看到的是 413 还是 ECONNRESET 取决于时序,不能拿来做断言。
let bodyDrainTimeouts = 0;
// JSON 嵌套深度上限。V8 的 JSON.parse 是按嵌套深度递归的,叠得太深会抛
// RangeError: Maximum call stack size exceeded——而这一抛发生在请求处理中途,
// 客户端拿不到任何响应(干等到自己的超时),日志里一行都留不下。
// 这不是纸上谈兵:171KB 的请求体配 5000 层嵌套就能稳定复现,任何脚本化客户端都造得出来。
// 真实的 Claude 请求嵌套不过十几层,256 给得极宽裕。
const MAX_JSON_DEPTH = 256;
// 只扫结构、不建对象;遇到深度越界或扫描量超限就返回 false(调用方按"请求体不合法"处理)。
// 字符串状态机是必须的:JSON 里带引号的括号(代码、正则)不能被当成结构。
function jsonDepthOk(text) {
  let depth = 0, inStr = false, esc = false;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === 92) esc = true;          // 反斜杠
      else if (c === 34) inStr = false;       // 双引号
      continue;
    }
    if (c === 34) inStr = true;
    else if (c === 123 || c === 91) { if (++depth > MAX_JSON_DEPTH) return false; }  // { [
    else if (c === 125 || c === 93) depth--;                                          // } ]
  }
  return true;
}
// 识图中继开关(图片块落盘+换指路文本,MIXR_IMAGE_RELAY=off 关闭;只作用于 claude 入口)
const IMAGE_RELAY_ON = process.env.MIXR_IMAGE_RELAY !== 'off';
// ---- 端到端超时预算 ----
// 客户端(Claude Code)默认 API_TIMEOUT_MS=300s 是整条请求的总预算,CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=120s
// 是"多久没收到字节就本地放弃"。本进程的三段超时必须**全部**落在客户端预算里面:
// 一旦反过来(以前三段都是 600s),客户端会先放弃并重发,我们还在替一条没人接收的响应占着
// 上游连接和渠道额度,日志也记成 499 client closed 而不是真实的 timeout。
// 所以:总 deadline 卡在最外层,三段各自再被它夹住,谁都超不出去。
const TOTAL_DEADLINE_MS = envInt('MIXR_TOTAL_DEADLINE_MS', 240000);
const FIRST_HEADER_TIMEOUT_MS = Math.min(envInt('MIXR_FIRST_HEADER_TIMEOUT_MS', 120000), TOTAL_DEADLINE_MS);
// 流式请求的上游一接受就会发响应头,迟迟等不到头基本就是死了,不必陪着耗到总预算
const STREAM_FIRST_HEADER_TIMEOUT_MS = Math.min(envInt('MIXR_STREAM_FIRST_HEADER_TIMEOUT_MS', 60000), TOTAL_DEADLINE_MS);
const firstHeaderTimeoutFor = stream => (stream ? STREAM_FIRST_HEADER_TIMEOUT_MS : FIRST_HEADER_TIMEOUT_MS);
// 兼容监听:旧客户端把 BASE_URL 写死到别的端口(如切换器/本地转换代理的端口)时,
// 让本进程顺带在那个端口上也服务——接管时**正在跑**的会话不必重启。best-effort,占不到只告警。
function altPorts(primary, ui) {
  const ports = String(process.env.MIXROUTER_ALT_PORTS || '').split(',').map(s => Number(s.trim()))
    .filter(p => Number.isInteger(p) && p > 0 && p < 65536 && p !== primary && p !== ui);
  return [...new Set(ports)];
}
// 上游两次字节之间:必须 **小于** 客户端的字节流空闲超时,否则客户端先本地放弃,
// 我们"上游空闲中断 + 换渠道"的诊断根本来不及送到(这正是长上下文被连杀的表现)
const STREAM_IDLE_TIMEOUT_MS = Math.min(envInt('MIXR_STREAM_IDLE_TIMEOUT_MS', 90000), TOTAL_DEADLINE_MS);
const NONSTREAM_TOTAL_TIMEOUT_MS = Math.min(envInt('MIXR_NONSTREAM_TOTAL_TIMEOUT_MS', 180000), TOTAL_DEADLINE_MS);
// 已经提交给客户端的流式响应:每隔这么久补一行 SSE 注释,让客户端的字节流空闲计时器知道连接还活着
// (上游在慢慢推理时这条通道会一直沉默)。0 = 关掉。
const SSE_KEEPALIVE_MS = envInt('MIXR_SSE_KEEPALIVE_MS', 15000, 0);
const TEST_TIMEOUT_MS = 15 * 1000;
const BETA_1M = 'context-1m-2025-08-07';
// agentrouter 等网关校验 UA 形态,裸 curl 一律 401;客户端没带 UA 时用它兜底
const DEFAULT_UA = 'claude-cli/2.1.219 (external, cli)';
// OpenAI 协议端点的兜底 UA(codex 自己带 codex_exec/… 或 codex_cli_rs/…,这个只兜非 codex 客户端)
const DEFAULT_UA_CODEX = 'codex_cli_rs/0.154.0 (external, cli)';
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const RING_SIZE = 500;
const BACKUP_KEEP = 5;
// 路由模式的客户端配置指向(代理不校验 token,仅占位——Codex 的 experimental_bearer_token 不能为空)
const ROUTER_ID = '@router';
const ROUTER_URL = `http://${HOST}:${PROXY_PORT}`;
const ROUTER_TOKEN = 'mixrouter-local';
const ROUTER_SECTION = 'mixr-router';
// ---- v3 会话分发 ----
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
// ---- v3.2 子代理槽位 ----
const SLOTS_FILE = path.join(DATA_DIR, 'slots.json');
// 会话绑定空闲多久后失效(默认 12h);同一对话中途换渠道会打断 prompt 缓存,故给足
const SESSION_TTL_MS = Number(process.env.MIXR_SESSION_TTL_MIN || 720) * 60 * 1000;
const SESSION_MAX = Number(process.env.MIXR_SESSION_MAX || 1000);
// 上游 429/5xx/连不上时把该渠道打入冷却,冷却期内不再被会话选中
const COOLDOWN_MS = envInt('MIXR_COOLDOWN_SEC', 60, 0, 2147483) * 1000;
// MAX_ATTEMPTS also caps actual network attempts, including conversion retries.
const MAX_ATTEMPTS = envInt('MIXR_MAX_ATTEMPTS', 3, 1, 100);
const CONV_RETRIES = envInt('MIXR_CONV_RETRIES', 3, 0, 100);
const FAILURE_THRESHOLD = envInt('MIXR_BREAKER_FAILURE_THRESHOLD', 3, 1, 100);
const RECOVERY_THRESHOLD = envInt('MIXR_BREAKER_RECOVERY_THRESHOLD', 1, 1, 100);
const health = require('./lib/upstream-health').createHealth({ cooldownMs: COOLDOWN_MS,
  failureThreshold: FAILURE_THRESHOLD, recoveryThreshold: RECOVERY_THRESHOLD });

// Responses 型的 Codex 通道会用 prompt_cache_key 做渠道亲和(TTL 1 小时),坏渠道
// 一旦钉上就整小时失败。key 按会话稳定(拿得到上游 prompt cache),失败时 +1 代。
const convCacheGens = new Map();
const convCacheBase = (sessionKey, providerId) => (`${providerId}-${sessionKey || 'anon'}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'mixrouter');
const convCacheKey = (sessionKey, providerId, gen) => (gen ? `${convCacheBase(sessionKey, providerId)}-g${gen}` : convCacheBase(sessionKey, providerId));
function rotateConvCacheGen(sessionKey, providerId) {
  const k = providerId + '\u0000' + (sessionKey || 'anon');
  if (convCacheGens.size > SESSION_MAX) convCacheGens.clear();
  const gen = ((convCacheGens.get(k) || 0) + 1) % 50;
  convCacheGens.set(k, gen);
  return gen;
}
const convCacheGen = (sessionKey, providerId) => convCacheGens.get(providerId + '\u0000' + (sessionKey || 'anon')) || 0;
// 会话标签开关(MIXR_SESSION_LABEL)与策略白名单都在拆分出去的模块里各留一份常量,
// 这里不再重复定义;需要用到的常量从模块取。
const { SESSION_LABEL } = identity;
// 客户端真实配置(测试时可用环境变量重定向到临时目录)
const CLAUDE_SETTINGS = process.env.MIXR_CLAUDE_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json');
const CODEX_CONFIG = process.env.MIXR_CODEX_CONFIG || path.join(os.homedir(), '.codex', 'config.toml');

// ---------------------------------------------------------------- 配置存取
function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}
// 渠道库:按应用分组。兼容 v2.0 的裸数组格式
function loadStore() {
  const raw = loadJson(PROVIDERS_FILE, null);
  if (Array.isArray(raw)) return { claude: raw, codex: [] };
  return { claude: (raw && raw.claude) || [], codex: (raw && raw.codex) || [] };
}
let store = loadStore();
let current = { claude: null, codex: null, zcode: null };
{ const raw = loadJson(PROVIDERS_FILE, null); if (raw && raw.current) current = { ...current, ...raw.current }; }

const saveStore = () => saveJson(PROVIDERS_FILE, { version: 2, current, claude: store.claude, codex: store.codex });
// 落盘失败就把内存回滚到改动之前。以前是"先改内存、再写磁盘":磁盘写不动(只读目录、
// 磁盘满、权限不对)时接口回 500,可渠道**已经**进了 store —— /api/state 看得见它、
// /api/switch 能切到它,唯独 providers.json 里没有。重启后它凭空消失,而中途这一段
// 行为完全不可解释。对比:configureClaudeSplit 一直是失败即回滚的。
// 快照用结构化克隆:store 里全是纯 JSON 值(渠道对象/字符串/数组),没有函数和循环引用。
function withStoreRollback(mutate) {
  const before = structuredClone({ claude: store.claude, codex: store.codex, current });
  try {
    mutate();
    saveStore();
  } catch (e) {
    store.claude = before.claude; store.codex = before.codex; current = { ...current, ...before.current };
    throw e;
  }
}
const storeOf = app => (app === 'codex' ? store.codex : store.claude);
const findProvider = id => store.claude.find(p => p.id === id) || store.codex.find(p => p.id === id) || null;
const providerApp = id => store.claude.some(p => p.id === id) ? 'claude' : (store.codex.some(p => p.id === id) ? 'codex' : null);

// 规则字段:
//   match    请求模型名子串(逗号分隔多个,大小写不敏感)
//   provider 单一目标渠道;pool 非空时优先用池(会话粘性分发)
//   pool     渠道池,元素为渠道 id 或 {provider, model, weight}
//   strategy round_robin(默认) | weighted | least_used | random
//   priority 数值大者先匹配(默认 0);同值按数组顺序
//   app      适用客户端组 claude | codex;留空 = 两组通用(池成员按组自动取舍)
//   when     附加匹配条件,全部满足才命中:{ session, ua, token } 均为子串
const defaultRoutes = () => ({
  rules: [
    { id: 'r1', match: 'opus, claude-3-opus', provider: '', model: '', pool: [], strategy: 'round_robin', priority: 0, when: {}, enabled: true },
    { id: 'r2', match: 'sonnet',              provider: '', model: '', pool: [], strategy: 'round_robin', priority: 0, when: {}, enabled: true },
    { id: 'r3', match: 'haiku',               provider: '', model: '', pool: [], strategy: 'round_robin', priority: 0, when: {}, enabled: true },
    { id: 'r4', match: 'fable',               provider: '', model: '', pool: [], strategy: 'round_robin', priority: 0, when: {}, enabled: true },
  ],
  default: { provider: '', model: '', pool: [], strategy: 'round_robin' },
});
let routes = loadJson(ROUTES_FILE, null);
if (!routes || !Array.isArray(routes.rules)) routes = defaultRoutes();
else routes = { rules: routes.rules.map(normalizeRule), default: normalizeRule(routes.default || {}) };
const saveRoutes = () => saveJson(ROUTES_FILE, routes);

// 启动时把"规则绑了个不存在的渠道"直接喊出来。这种规则平时安安静静,
// 直到请求打上来才 503,而报错还说"没有匹配的路由,或路由未绑定渠道"——
// 控制台里那条规则明明显示着"已绑定"。用户只能自己一条条翻规则找僵尸引用。
// 删渠道时虽然会顺手解开引用,但 routes.json 可能是手改的、或从旧备份恢复的。
function reportGhostRoutes() {
  const bad = [];
  // 兜底路由经 normalizeRule 也会拿到一个 id,不能靠"有没有 id"区分它和普通规则
  const scan = (r, label) => {
    for (const g of ghostRefs(r)) bad.push(`${label} 的${g.where}指向已不存在的渠道 ${g.id}`);
  };
  for (const r of routes.rules || []) scan(r, `规则 ${r && r.id ? r.id : '?'}(match "${(r && r.match) || '*'}")`);
  scan(routes.default, '兜底路由');
  if (bad.length) {
    console.warn(`[mixrouter] 路由里有 ${bad.length} 处僵尸引用(渠道已删除,规则还指着它)——命中这些规则的请求会直接 503:\n  - ${bad.join('\n  - ')}\n  请在控制台 http://127.0.0.1:${UI_PORT} 的「路由」页重新选择目标渠道。`);
  }
  return bad;
}

// ---------------------------------------------------------------- 子代理槽位(v3.2)
// 槽位 = 一个命名别名绑定「渠道 + 模型」,让客户端的子代理/后台任务各走各的上游:
//   Claude 组固定四个槽(main/opus/sonnet/haiku),别名 mixr-<槽名> 写进客户端 env;
//   Codex 组槽名自拟(如 worker/reviewer),codex exec -m mixr-<槽名> 即可选用。
// 请求模型名精确等于别名时按槽位分发,优先于一切路由规则;槽位目标不受会话粘性影响
// (粘性只在同一条规则的池内生效),渠道停用会给出明确的 provider_disabled_error。
const CLAUDE_SLOTS = ['main', 'opus', 'sonnet', 'fable', 'haiku', 'subagent'];
const CLAUDE_SLOT_ENV = {
  main: 'ANTHROPIC_MODEL',
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  subagent: 'CLAUDE_CODE_SUBAGENT_MODEL',
};
const slotAlias = (app, name) => 'mixr-' + name;
// 渠道级模型映射(cc-switch 同款):直连「切换」时写入对应 env,值可带 [1M] 能力声明
const CLAUDE_SLOT_KEYS = ['opus', 'sonnet', 'fable', 'haiku', 'subagent'];
const normalizeChannelSlots = slots => {
  // 传了非对象(字符串/数字/数组)就明确报错。以前这里是 `typeof slots === 'object' ? slots : {}`,
  // 于是 {slots:"nope"} 会把该渠道**所有槽位一次清空**并回 200:用户以为自己改的是某一样,
  // 实际把整组映射抹平了,而且没有任何提示。
  if (slots !== undefined && slots !== null && (typeof slots !== 'object' || Array.isArray(slots)))
    throw zcodeConfig.invalid('slots 必须是对象(键为槽位名,值为模型名)');
  const src = (slots && typeof slots === 'object') ? slots : {};
  const out = {};
  for (const k of CLAUDE_SLOT_KEYS) {
    const v = src[k];
    if (v === undefined || v === null || v === '') { out[k] = ''; continue; }
    if (typeof v !== 'string' && !(typeof v === 'number' && Number.isFinite(v)))
      throw zcodeConfig.invalid(`slots.${k} 必须是字符串`);
    out[k] = String(v).trim();
  }
  return out;
};
const CODEX_SLOT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;

function loadSlots() {
  const raw = loadJson(SLOTS_FILE, null);
  return {
    claude: (raw && typeof raw.claude === 'object' && raw.claude) || {},
    codex: (raw && typeof raw.codex === 'object' && raw.codex) || {},
  };
}
let slotMap = loadSlots();
const saveSlots = () => saveJson(SLOTS_FILE, { version: 1, claude: slotMap.claude, codex: slotMap.codex });

// 请求模型名 → 命中的槽位。返回 null 表示不是槽位别名,继续走普通规则。
// model 落点:Claude 槽用绑定时选的模型(空串回退渠道第一个);Codex 渠道自带模型名。
function resolveSlot(app, modelIn) {
  const m = String(modelIn || '').trim().toLowerCase();
  if (!m.startsWith('mixr-')) return null;
  const reg = slotMap[app] || {};
  for (const name of Object.keys(reg)) {
    const s = reg[name];
    if (!s || !s.provider) continue;
    if (m !== slotAlias(app, name)) continue;
    const p = storeOf(app).find(x => x.id === s.provider) || null;
    const model = app === 'codex' ? ((p && p.model) || '')
      : (s.model || (p && Array.isArray(p.models) && p.models[0]) || '');
    return {
      name,
      provider: p,
      model,
      // rule.model 带上落点模型,poolMembers 才能把 Claude 槽的模型送进转发(空 = 透传别名)
      rule: {
        id: `slot:${app}/${name}`, match: slotAlias(app, name), provider: s.provider,
        model, pool: [], strategy: 'round_robin', priority: 1000, app, when: {}, enabled: true,
      },
    };
  }
  return null;
}

// 槽位写入校验:返回错误文案或 null。body 形如 {claude:{opus:{provider,model}|null}, codex:{...}}
function validateSlotPut(body) {
  for (const app of ['claude', 'codex']) {
    const patch = body[app];
    if (patch === undefined) continue;
    if (!zcodeConfig.isObject(patch)) return `${app} 槽位必须是对象`;
    for (const [name, val] of Object.entries(patch)) {
      if (app === 'claude' && !CLAUDE_SLOTS.includes(name))
        return `Claude 槽位只能是 ${CLAUDE_SLOTS.join(' / ')},收到 "${name}"`;
      if (app === 'codex' && !CODEX_SLOT_NAME_RE.test(name))
        return `Codex 槽位名只能用小写字母、数字、连字符(≤24 位),收到 "${name}"`;
      if (val === null) continue;
      if (!zcodeConfig.isObject(val) || !val.provider || typeof val.provider !== 'string')
        return `槽位 "${name}" 必须是 {provider, model} 或 null`;
      if (!findProvider(val.provider) || providerApp(val.provider) !== app)
        return `槽位 "${name}" 绑定的渠道不存在(须为 ${app === 'codex' ? 'Codex' : 'Claude'} 组渠道)`;
      if (app === 'claude' && val.model !== undefined && typeof val.model !== 'string')
        return `槽位 "${name}" 的 model 必须是字符串`;
      // dropTools:字符串数组(工具名或尾通配 'mcp__*')。不校验就会带着坏值进转发,
      // 到请求时才以"工具没剥掉"的形式静默失效——查起来要翻日志才知道配错了。
      if (val.dropTools !== undefined) {
        if (!Array.isArray(val.dropTools) || val.dropTools.some(x => typeof x !== 'string' || !x.trim()))
          return `槽位 "${name}" 的 dropTools 必须是非空字符串数组(工具名,或尾部通配如 "mcp__*")`;
      }
    }
  }
  return null;
}

function claudeSplitPatch(body) {
  const bad = message => { throw Object.assign(new Error(message), { statusCode: 400 }); };
  const target = (value, label) => {
    if (!zcodeConfig.isObject(value) || typeof value.provider !== 'string' ||
        typeof value.model !== 'string' || !value.model.trim()) bad(`${label} 必须指定 provider 和 model`);
    const provider = store.claude.find(p => p.id === value.provider);
    if (!provider || provider.enabled === false) bad(`${label} 必须选择已启用的 Claude 组渠道`);
    return { provider: provider.id, model: value.model.trim() };
  };
  if (body.apply !== undefined && typeof body.apply !== 'boolean') bad('apply 必须是布尔值');
  const subagent = target(body.subagent, '子代理');
  if (body.main === undefined) {
    const fixed = CLAUDE_SLOTS.filter(n => n !== 'subagent').map(n => slotMap.claude[n]);
    if (fixed.some(s => !s || !s.provider || !s.model) ||
        fixed.some(s => s.provider !== fixed[0].provider || s.model !== fixed[0].model))
      bad('请先指定 main 建立统一主槽，再单独切换 subagent');
    target(fixed[0], '主槽');
    return { subagent };
  }
  const main = target(body.main, '主槽');
  return Object.fromEntries(CLAUDE_SLOTS.map(n => [n, { ...(n === 'subagent' ? subagent : main) }]));
}

function configureClaudeSplit(body) {
  const patch = claudeSplitPatch(body);
  const previous = slotMap;
  slotMap = { ...slotMap, claude: { ...slotMap.claude, ...patch } };
  try { saveSlots(); } catch (e) { slotMap = previous; throw e; }
  // 路由先持久化,再改客户端;启动只读 slots.json,不自动回放客户端备份。
  if (body.apply) {
    switchClaudeRouter({ slots: true });
    current.claude = ROUTER_ID;
    saveStore();
  }
  return { ok: true, applied: !!body.apply, slots: slotsPublic().claude };
}

// 控制台用:槽位一览(带渠道名/落点模型/停用状态;不含密钥)
function slotsPublic() {
  const entry = (app, name) => {
    const s = (slotMap[app] || {})[name];
    const p = s && s.provider ? findProvider(s.provider) : null;
    const model = p ? (app === 'codex' ? (p.model || '') : (s.model || (Array.isArray(p.models) && p.models[0]) || '')) : (s && s.model) || '';
    return {
      name, alias: slotAlias(app, name), env: app === 'claude' ? CLAUDE_SLOT_ENV[name] : '',
      provider: s ? s.provider : '', provider_name: p ? p.name : '',
      enabled: !!p && p.enabled !== false, model,
      // 回给控制台,一是让剥离规则可见,二是防止 UI 保存 provider/model 时把它当未知字段丢掉
      dropTools: (s && Array.isArray(s.dropTools)) ? s.dropTools : [],
    };
  };
  return {
    claude: CLAUDE_SLOTS.map(n => entry('claude', n)),
    codex: Object.keys(slotMap.codex || {}).filter(n => slotMap.codex[n]).map(n => entry('codex', n)),
  };
}

// 从控制台存进来的规则一律过一遍 rulesLib.normalizeRule(见 lib/routing/rules.js):
// 字段类型收敛,免得坏数据埋到转发时才炸。
// 用函数声明而不是 const 别名:routes 初始化在上面就要用到它,const 会踩 TDZ。
function normalizeRule(r) { return rulesLib.normalizeRule(r); }

// ---------------------------------------------------------------- 会话身份
// 身份提取(parseSessionId / bodySystemText / firstUserText / codex* / sessionIdentity /
// sessionLabel / applyLabel / bodyRouteText)整体搬到 lib/session/identity.js,这里只做再导出。
const {
  parseSessionId, bodySystemText, firstUserText,
  codexHeaderSessionId, codexBodySessionId, codexSystemText, codexUserTexts, codexFirstUserText,
  sessionIdentity, sessionLabel, applyLabel, sessionKeyOf, bodyRouteText,
} = identity;

// ---------------------------------------------------------------- 会话绑定与渠道池
// 绑定表、冷却表、轮转游标与"挑哪个渠道"的决定都在 lib/routing/sessions.js 的实例里
// (见该模块头部注释)。这里只把本进程的数据文件、TTL、上限与渠道可用性判断接进去。
const sess = createSessionStore({
  sessionsFile: SESSIONS_FILE, ttlMs: SESSION_TTL_MS, max: SESSION_MAX,
  cooldownMs: COOLDOWN_MS, loadJson, saveJson,
  storeOf: app => storeOf(app), providerEligible: id => providerEligible(id),
});

// 渠道可用性:冷却表 + 上游健康。冷却表由 lib/routing/sessions.js 持有
const inCooldown = id => sess.inCooldown(id);
const providerEligible = id => !inCooldown(id) && health.eligible(id);
const markCooldown = (providerId, status) => sess.markCooldown(providerId);
const pruneSessions = () => sess.prune();

// 立即落盘(退出路径)
function flushSessions() { sess.flush(); }
function saveSessionsSoon() { sess.saveSoon(); }
function loadSessions() { sess.load(); }

const retryableStatus = status => status === 429 || status >= 500;
function errorClass(status, code = '') {
  if (code) return ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET'].includes(code) ? code.toLowerCase() : 'network_error';
  if (status === 401 || status === 403) return 'authentication';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'upstream_server';
  return status >= 400 ? 'upstream_request' : '';
}
function healthStatus() {
  return { settings: { total_deadline_ms: TOTAL_DEADLINE_MS, first_header_timeout_ms: FIRST_HEADER_TIMEOUT_MS,
    stream_first_header_timeout_ms: STREAM_FIRST_HEADER_TIMEOUT_MS,
    stream_idle_timeout_ms: STREAM_IDLE_TIMEOUT_MS, sse_keepalive_ms: SSE_KEEPALIVE_MS,
    nonstream_total_timeout_ms: NONSTREAM_TOTAL_TIMEOUT_MS, max_attempts: MAX_ATTEMPTS, conversion_retries: CONV_RETRIES,
    // 一次请求真正允许的上游调用总数:候选渠道数 + 换 key 重试数 + 带图改写重打 1 次。
    // 上界由实测得出(见 maxUpstreamCalls 的注释),不是两个旋钮相乘
    max_upstream_calls: Math.max(1, MAX_ATTEMPTS) + Math.max(0, CONV_RETRIES) + 1,
    cooldown_ms: COOLDOWN_MS, failure_threshold: FAILURE_THRESHOLD, recovery_threshold: RECOVERY_THRESHOLD, half_open_max_probes: 1 },
  providers: ['claude', 'codex'].flatMap(app => storeOf(app).map(p => ({ provider: p.id, app,
    enabled: p.enabled !== false, ...health.view(p.id), cooldown_until: inCooldown(p.id) ? sess.cooldowns[p.id] : 0,
    eligible: p.enabled !== false && providerEligible(p.id) }))) };
}

// 池成员归一化 / 僵尸引用 / 归属判断 / 策略挑选都在 lib/routing/ 下;
// 这里保持同名同签名的薄包装,调用点与 module.exports 一字不用改。
// pickMember 是例外:它去掉了从来没人读过的第三个按位形参,调用点同步改过。
const poolMembers = (rule, app = 'claude') => poolLib.poolMembers(storeOf(app), rule, app);
const ghostRefs = rule => poolLib.ghostRefs(findProvider, rule);
const ruleBelongsToApp = (rule, app) => rulesLib.ruleBelongsToApp(rule, app, providerApp);
const strategyOf = strategyLib.strategyOf;
const pickWeighted = strategyLib.pickWeighted;
// 第三个按位形参 key 是既存死参数:lib/routing/strategy.js 的 pickMember 从头到尾没读过
// 它(拆分前的单体同签名、同样不读,所以不是拆分带进来的)。留着它,读代码的人会以为
// 挑选是按会话分桶的,而游标实际只按 rule.id 存;签名一改,多出来的实参还会落进 opts 槽,
// 把 TypeError 埋在离真因很远的地方。删掉它,opts 直接落第三位。
const pickMember = (rule, members) => strategyLib.pickMember(rule, members,
  { eligible: providerEligible, activeCount: id => sess.activeCount(id), pools: sess.pools });

// 拿到本会话该走的渠道(粘性/钉定/重绑的语义见 lib/routing/sessions.js)
const resolveSessionTarget = (rule, members, key, label, kind, app = 'claude', fallbackStrategy) =>
  sess.resolveTarget(rule, members, key, label, kind, app, fallbackStrategy);

const sessionEntry = (key, kind, members, label, app = 'claude') => sess.entry(key, kind, label, app);

loadSessions();

// 控制台用:当前活跃会话一览(不含任何密钥;key 只给短 id 便于对照日志)
const sessionList = () => sess.list({ findProvider, short: sessionKeyOf });

// ---------------------------------------------------------------- 请求日志
const ring = [];
function logRequest(entry) {
  ring.push(entry);
  if (ring.length > RING_SIZE) ring.shift();
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > LOG_ROTATE_BYTES) {
      try { fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch {}
    }
    fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n');
  } catch {}
}
function todayStats() {
  const d = new Date(); const day = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  let reqs = 0, inTok = 0, outTok = 0;
  for (const e of ring) {
    const ed = new Date(e.ts); const eday = `${ed.getFullYear()}-${ed.getMonth() + 1}-${ed.getDate()}`;
    if (eday !== day) continue;
    reqs++; inTok += e.in || 0; outTok += e.out || 0;
  }
  return { reqs, inTok, outTok };
}

// 内容分流(when.body)的匹配文本由 lib/session/identity.js 的 bodyRouteText 提供
// (只看 system/instructions + 最后一条消息,历史不进匹配文本)
// ---------------------------------------------------------------- 路由解析
// match 为请求模型名的子串,逗号分隔多个,大小写不敏感
// 先按 priority 降序(同值保持数组顺序),命中首个启用且满足 when 的规则
// 路由目标来自哪一组由端点决定:Anthropic 端点取 Claude 组,OpenAI 端点取 Codex 组
// 具体匹配顺序与返回形状见 lib/routing/resolve.js
const matchWhen = rulesLib.matchWhen;
const resolveRoute = createResolver({
  getRoutes: () => routes, storeOf: app => storeOf(app),
  resolveSlot: (app, modelIn) => resolveSlot(app, modelIn),
  findProvider, providerApp,
});

// 目标模型带 [1M] 后缀 → 去掉后缀并追加 1M beta 头
function applyModel(targetModel, headers) {
  let model = String(targetModel || '');
  if (/\[1m\]$/i.test(model)) {
    model = model.replace(/\[1m\]$/i, '');
    const beta = headers['anthropic-beta'];
    headers['anthropic-beta'] = beta ? (beta.includes(BETA_1M) ? beta : beta + ',' + BETA_1M) : BETA_1M;
  }
  return model;
}

function anthropicError(res, status, type, message) {
  const body = JSON.stringify({ type: 'error', error: { type, message } });
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

// OpenAI 端点(Codex)要 OpenAI 形状的错误体,回 Anthropic 形状它只会打印一句无法解析的报错
function openaiError(res, status, type, message) {
  const body = JSON.stringify({ error: { message, type: String(type).replace(/_error$/, ''), code: type } });
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
// 按端点协议选错误体
const protoError = (res, app, status, type, message) =>
  app === 'codex' ? openaiError(res, status, type, message) : anthropicError(res, status, type, message);

// HTTP 头值消洗与 base_url 校验见 lib/routing/headers.js(与上游转发共用的纯函数)
const safeHeader = headersLib.safeHeader;
const authHeaderValue = headersLib.authHeaderValue;
const hasCtlChar = headersLib.hasCtlChar;
const validBaseUrl = headersLib.validBaseUrl;

// 从 SSE/JSON 响应文本里尽力抠 usage(输入来自 message_start,输出来自 message_delta)
function extractUsage(text) {
  // 三个字段一律取最后一次出现:Anthropic 系网关的 message_start 常给 usage:0,真值在流末尾的
  // message_delta——首匹配抠到 0,glm-5.3 直通 677/692 条 in/out 全 0 就是这么丢的
  return {
    in: lastNum(text, /"input_tokens"\s*:\s*(\d+)/),
    out: lastNum(text, /"output_tokens"\s*:\s*(\d+)/),
    cache_read: lastNum(text, /"cache_read_input_tokens"\s*:\s*(\d+)/),
  };
}

// 取文本里该字段"最后一次"出现的值(OpenAI 系的 usage 在流的末尾才齐;中途事件可能带旧值)
function lastNum(text, re) {
  const g = new RegExp(re.source, 'g');
  let m, v = 0;
  while ((m = g.exec(text)) !== null) v = Number(m[1]);
  return v;
}
// OpenAI 两种协议的 usage 抽取(流式累积文本与整包 JSON 都适用)
//   responses: input_tokens / output_tokens / input_tokens_details.cached_tokens
//   chat:      prompt_tokens / completion_tokens / prompt_tokens_details.cached_tokens
function extractUsageOpenAI(kind, text) {
  const u = kind === 'responses'
    ? { in: lastNum(text, /"input_tokens"\s*:\s*(\d+)/), out: lastNum(text, /"output_tokens"\s*:\s*(\d+)/) }
    : { in: lastNum(text, /"prompt_tokens"\s*:\s*(\d+)/), out: lastNum(text, /"completion_tokens"\s*:\s*(\d+)/) };
  u.cache_read = lastNum(text, /"cached_tokens"\s*:\s*(\d+)/);
  return u;
}
const extractUsageFor = (wire, text) => wire === 'anthropic' ? extractUsage(text) : extractUsageOpenAI(wire, text);

// ---------------------------------------------------------------- OpenAI 协议翻译(responses ⇄ chat)
// Codex 只说 /v1/responses;上游若只开 chat/completions(如 GLM 系网关),由代理现场翻译。
// 逻辑来自本机实战过的独立代理,踩过的坑照旧:首个文本 delta 之前必须先发 output_item.added,
// 否则 codex 报 "OutputTextDelta without active item";工具调用整包下发即可,分片增量非必需。
const randId = prefix => prefix + crypto.randomBytes(8).toString('hex');

function chatImagePart(b) {
  const url = b.image_url_data_url || b.image_url || b.url;
  if (typeof url !== 'string' || !url) return null;
  if (typeof b.image_url === 'object' && b.image_url && b.image_url.url) return { type: 'image_url', image_url: { url: b.image_url.url } };
  return { type: 'image_url', image_url: { url } };
}
// 一条 responses input item → 若干条 chat messages(就地 push)
function itemToChatMessages(item, messages, opts) {
  if (typeof item === 'string') { messages.push({ role: 'user', content: item }); return; }
  if (!item || typeof item !== 'object') return;
  switch (item.type) {
    case 'message': {
      const role = item.role === 'developer' ? 'system' : (item.role || 'user');
      const c = item.content;
      if (typeof c === 'string') { messages.push({ role, content: c }); return; }
      if (!Array.isArray(c)) { messages.push({ role, content: '' }); return; }
      const texts = [], images = [];
      for (const b of c) {
        if (typeof b === 'string') { texts.push(b); continue; }
        if (!b) continue;
        if (b.type === 'input_text' || b.type === 'output_text' || b.type === 'text') texts.push(b.text || '');
        else if (b.type === 'input_image' || b.type === 'image_url') {
          const part = chatImagePart(b);
          if (part && !opts.dropImages) images.push(part);
          else texts.push('[图片:该渠道按配置丢弃图片,模型看不到它]');
        }
      }
      const content = images.length
        ? [...(texts.length ? [{ type: 'text', text: texts.join('\n') }] : []), ...images]
        : texts.join('\n');
      messages.push({ role, content });
      return;
    }
    case 'function_call':
      // 助手上一轮的工具调用 → assistant.tool_calls
      messages.push({ role: 'assistant', content: '',
        tool_calls: [{ id: item.call_id || item.id || randId('call_'), type: 'function',
          function: { name: item.name || '', arguments: item.arguments || '{}' } }] });
      return;
    case 'function_call_output': {
      let out = item.output;
      // 个别客户端把 output 包成 {content:[{text}]} 对象
      if (out && typeof out === 'object' && Array.isArray(out.content)) out = out.content.map(b => (b && b.text) || '').join('\n');
      if (typeof out !== 'string') out = JSON.stringify(out === undefined ? '' : out);
      messages.push({ role: 'tool', tool_call_id: item.call_id || item.id || '', content: out });
      return;
    }
    case 'reasoning':
    case 'reasoning_summary':
      return;  // chat 协议不认 reasoning item,丢弃(模型每轮自行思考)
    default:
      return;  // 未知 item(local_shell_call / web_search_call / computer_call 等)忽略,避免上游 400
  }
}
// responses 工具选择 → chat 形状(Codex 默认发字符串 "auto")
function chatToolChoice(tc) {
  if (!tc || typeof tc !== 'object') return tc === undefined ? 'auto' : tc;
  if (tc.type === 'function' && tc.name) return { type: 'function', function: { name: tc.name } };
  if (tc.type === 'function' && tc.function) return tc;
  return 'auto';
}
// 请求方向:responses → chat/completions
function responsesToChat(body, provider) {
  const messages = [];
  if (body.instructions) messages.push({ role: 'system', content: String(body.instructions) });
  const input = body.input;
  if (Array.isArray(input)) for (const it of input) itemToChatMessages(it, messages, { dropImages: !!(provider && provider.drop_images) });
  else if (typeof input === 'string') messages.push({ role: 'user', content: input });
  if (!messages.some(m => m.role === 'user')) messages.push({ role: 'user', content: '(empty request)' });

  const out = { model: body.model, messages, stream: body.stream !== false };
  if (body.max_output_tokens) out.max_tokens = body.max_output_tokens;
  if (body.temperature != null) out.temperature = body.temperature;
  if (out.stream) out.stream_options = { include_usage: true };  // 统计需要 usage,得主动要
  if (Array.isArray(body.tools) && body.tools.length) {
    const tools = body.tools
      .filter(t => t && t.type === 'function' && t.name)
      .map(t => ({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } } }));
    if (tools.length) {
      out.tools = tools;
      if (body.tool_choice != null) out.tool_choice = chatToolChoice(body.tool_choice);
      if (body.parallel_tool_calls != null) out.parallel_tool_calls = body.parallel_tool_calls;
    }
  }
  return out;
}
const responsesUsage = u => {
  const cached = (u && u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  return {
    input_tokens: (u && u.prompt_tokens) || 0,
    output_tokens: (u && u.completion_tokens) || 0,
    total_tokens: (u && u.total_tokens) || 0,
    ...(cached ? { input_tokens_details: { cached_tokens: cached } } : {}),
  };
};
// 响应方向(非流式):chat JSON → responses JSON
function chatJsonToResponses(j, model) {
  const msg = ((j && j.choices && j.choices[0]) || {}).message || {};
  const output = [];
  if (msg.content) output.push({ type: 'message', id: randId('msg_'), role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: String(msg.content), annotations: [] }] });
  for (const [i, tc] of (msg.tool_calls || []).entries()) {
    output.push({ type: 'function_call', id: 'fc_' + i, call_id: tc.id || ('call_' + i),
      name: (tc.function && tc.function.name) || '', arguments: (tc.function && tc.function.arguments) || '{}', status: 'completed' });
  }
  return { id: (j && j.id) || randId('resp_'), object: 'response', status: 'completed', model, output, usage: responsesUsage(j && j.usage) };
}
// 把一个完整的 responses 对象摊成 SSE 事件序列(客户端要流式、上游却整包回了 JSON 时用)
function emitResponsesSse(res, resp, extraHeaders) {
  const sse = obj => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {} };
  // 注意顺序:extraHeaders 里带着上游的 Content-Type(可能是 application/json),必须让它先铺、再由我们盖掉
  res.writeHead(200, { ...(extraHeaders || {}), 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  sse({ type: 'response.created', response: { id: resp.id, object: 'response', status: 'in_progress', model: resp.model, output: [] } });
  (resp.output || []).forEach((item, i) => {
    sse({ type: 'response.output_item.added', output_index: i, item: { ...item, status: 'in_progress', content: item.type === 'message' ? [] : undefined } });
    if (item.type === 'message') {
      const text = ((item.content || [])[0] || {}).text || '';
      sse({ type: 'response.content_part.added', item_id: item.id, output_index: i, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      if (text) sse({ type: 'response.output_text.delta', item_id: item.id, output_index: i, content_index: 0, delta: text });
      sse({ type: 'response.output_text.done', item_id: item.id, output_index: i, content_index: 0, text });
      sse({ type: 'response.content_part.done', item_id: item.id, output_index: i, content_index: 0, part: { type: 'output_text', text, annotations: [] } });
    }
    sse({ type: 'response.output_item.done', output_index: i, item });
  });
  sse({ type: 'response.completed', response: resp });
  try { res.end(); } catch {}
}
// 响应方向(流式):chat SSE → responses SSE。onUsage 收尾时回报 usage(给日志/统计)
function streamChatAsResponses(cres, res, model, onUsage, extraHeaders) {
  const sse = obj => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {} };
  // 注意顺序:extraHeaders 里带着上游的 Content-Type,必须让它先铺、再由我们盖掉
  res.writeHead(200, { ...(extraHeaders || {}), 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const respId = randId('resp_'), itemId = randId('msg_');
  sse({ type: 'response.created', response: { id: respId, object: 'response', status: 'in_progress', model, output: [] } });

  let text = '', buffer = '', usage = null, finished = false, itemSent = false;
  const toolCalls = new Map();  // index -> {id, name, args}

  const ensureItem = () => {
    if (itemSent) return;
    itemSent = true;
    sse({ type: 'response.output_item.added', output_index: 0,
      item: { type: 'message', id: itemId, role: 'assistant', status: 'in_progress', content: [] } });
    sse({ type: 'response.content_part.added', item_id: itemId, output_index: 0, content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] } });
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    const output = [];
    if (text) {
      ensureItem();
      sse({ type: 'response.output_text.done', item_id: itemId, output_index: 0, content_index: 0, text });
      sse({ type: 'response.content_part.done', item_id: itemId, output_index: 0, content_index: 0,
        part: { type: 'output_text', text, annotations: [] } });
      const item = { type: 'message', id: itemId, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }] };
      sse({ type: 'response.output_item.done', output_index: 0, item });
      output.push(item);
    }
    for (const [i, tc] of toolCalls) {
      const idx = output.length;
      const item = { type: 'function_call', id: 'fc_' + respId + '_' + i, call_id: tc.id || ('call_' + respId + '_' + i),
        name: tc.name, arguments: tc.args || '{}', status: 'completed' };
      sse({ type: 'response.output_item.added', output_index: idx, item: { ...item, status: 'in_progress' } });
      sse({ type: 'response.output_item.done', output_index: idx, item });
      output.push(item);
    }
    sse({ type: 'response.completed', response: { id: respId, object: 'response', status: 'completed', model, output, usage: responsesUsage(usage) } });
    if (onUsage) onUsage(responsesUsage(usage));
    try { res.end(); } catch {}
  };

  cres.on('data', chunk => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') { finish(); return; }
      let data;
      try { data = JSON.parse(payload); } catch { continue; }
      if (data.usage) usage = data.usage;
      const delta = ((data.choices || [])[0] || {}).delta;
      if (!delta) continue;
      if (delta.content) {
        ensureItem();
        text += delta.content;
        sse({ type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: delta.content });
      }
      for (const tc of (Array.isArray(delta.tool_calls) ? delta.tool_calls : [])) {
        const idx = tc.index ?? 0;
        const acc = toolCalls.get(idx) || { id: '', name: '', args: '' };
        if (tc.id) acc.id = tc.id;
        if (tc.function && tc.function.name) acc.name = tc.function.name;
        if (tc.function && tc.function.arguments) acc.args += tc.function.arguments;
        toolCalls.set(idx, acc);
      }
    }
  });
  cres.on('end', finish);
  cres.on('error', finish);
}

// ---------------------------------------------------------------- 代理服务
// 端点 → 客户端组与协议:Claude 组说 Anthropic,Codex 组说 OpenAI
// 端点识别与协议→上游路径换算见 lib/routing/endpoints.js
const ENDPOINTS = endpoints.ENDPOINTS;
const classifyProxyRequest = endpoints.classifyProxyRequest;
const wireOf = endpoints.wireOf;
const upstreamPathOf = endpoints.upstreamPathOf;
const joinUpstreamPath = endpoints.joinUpstreamPath;

// GET /v1/models:只读清单(Codex 组渠道的模型 + 路由目标模型 + Codex 槽位别名),给会探模型的客户端用
function modelList() {
  const seen = new Set(), data = [];
  const add = (id, owner) => {
    const k = id + '\u0000' + owner;
    if (!id || seen.has(k)) return;
    seen.add(k);
    data.push({ id, object: 'model', owned_by: owner });
  };
  for (const p of store.codex) if (p.enabled !== false && p.model) add(p.model, p.name);
  for (const [name, s] of Object.entries(slotMap.codex || {})) {
    if (s && s.provider) add(slotAlias('codex', name), 'slot:' + name);
  }
  for (const r of [...(routes.rules || []), routes.default || {}]) {
    if (!r) continue;
    if (r.model) add(r.model, 'route');
    for (const m of r.pool || []) if (typeof m === 'object' && m && m.model) add(m.model, 'route');
  }
  return { object: 'list', data };
}

function proxyHandler(req, res) {
  const pathOnly = String(req.url || '').split('?')[0];
  if (req.method === 'GET' && (pathOnly === '/healthz' || pathOnly === '/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, service: 'mixrouter', version: VERSION }));
  }
  // 客户端探活:HEAD 四个端点都回 200;GET /v1/models 给个只读模型清单
  if (req.method === 'HEAD' && ENDPOINTS.some(e => e.re.test(pathOnly))) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end();
  }
  if (req.method === 'GET' && pathOnly === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(modelList()));
  }
  const ep = classifyProxyRequest(req);
  if (!ep) return protoError(res, 'claude', 404, 'not_found_error',
    `mixrouter 支持 POST /v1/messages、/v1/messages/count_tokens(Claude)与 /v1/responses、/v1/chat/completions(Codex),收到 ${req.method} ${req.url}`);

  const chunks = []; let size = 0; let rejected = false; let drained = 0; let tooLargeSent = false; let drainAborted = false;
  let drainTimer = null;
  // 413 只在请求体收完(或排空超限、或排空超时)之后发,发一次。
  // 顺序很要紧:请求体没收完就结束响应,Node 会直接销毁这条 socket,客户端只看到
  // ECONNRESET/EPIPE,连"超了多大上限"这句都收不到。test/proxy.test.js 的大请求用例
  // 一把 write 整个包,偶发 write ECONNRESET 就是这么来的。
  const sendTooLarge = () => {
    if (tooLargeSent) return;
    tooLargeSent = true;
    // 这是唯一的出口,所以定时器在这里统一清掉:end/error/close/击穿/超时五条路径都经过它,
    // 少清一次就会留一个悬挂定时器把进程吊住(测试子进程退不出去)。
    if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
    if (req.destroyed || res.writableEnded) return;
    try { if (!res.headersSent) protoError(res, ep.app, 413, 'invalid_request_error', `请求体超过 ${Math.floor(BODY_LIMIT / 1024 / 1024)}MB 上限`); } catch {}
  };
  const overLimit = () => {
    if (rejected) return;
    rejected = true;
    chunks.length = 0;                        // 已收的部分不再需要,立刻放掉这块内存
    // 不炸 socket:继续排水丢弃剩余数据,排完再把 413 干净送达
    req.removeAllListeners('data');
    req.removeAllListeners('end');
    req.on('data', c => {
      drained += c.length;
      if (drained <= BODY_DRAIN_EXTRA || drainAborted) return;
      // 客户端超出排空预算还在灌:先把 413 发出去,等它 flush 完再断,别让它把连接占死。
      // 击穿只计一次——pause() 之后仍可能有已排队的 data 事件进来
      drainAborted = true;
      bodyDrainAborts++;
      sendTooLarge();
      const kill = () => { try { req.destroy(); } catch {} };
      res.once('finish', kill);
      res.once('close', kill);
      req.pause();
    });
    req.once('end', sendTooLarge);
    req.once('error', sendTooLarge);
    req.once('close', sendTooLarge);
    // 时间兜底:客户端超限后停住不发时,上面三个事件一个都不会来,字节预算也撞不到。
    // 到点主动发 413 再断,不让这条连接挂到 Node 的 requestTimeout(默认 300s)。
    if (BODY_DRAIN_MS > 0) {
      drainTimer = setTimeout(() => {
        drainTimer = null;
        bodyDrainTimeouts++;
        sendTooLarge();
        const kill = () => { try { req.destroy(); } catch {} };
        res.once('finish', kill);
        res.once('close', kill);
      }, BODY_DRAIN_MS);
    }
    req.resume();
  };
  req.on('data', c => { size += c.length; if (size > BODY_LIMIT) return overLimit(); chunks.push(c); });
  req.on('end', () => {
    if (rejected) return;
    const raw = Buffer.concat(chunks).toString('utf8');
    // 深度先查:JSON.parse 递归太深会抛 RangeError,那不是 catch 得住的"JSON 不合法",
    // 而是直接掀掉这一次请求处理(客户端零响应)。见 MAX_JSON_DEPTH 的注释。
    if (!jsonDepthOk(raw)) return protoError(res, ep.app, 400, 'invalid_request_error', `请求体嵌套层数超过 ${MAX_JSON_DEPTH} 层,拒绝解析`);
    let body;
    try { body = JSON.parse(raw); }
    catch { return protoError(res, ep.app, 400, 'invalid_request_error', '请求体不是合法 JSON'); }

    const modelIn = body.model || '';
    const ident = sessionIdentity(req, body, ep.app);
    const label = sessionLabel(body, ep.app);
    // 内容分流(when.body)只看「system/instructions + 最后一条消息」,不看整段历史:
    // 整包 body 里带着全部对话,历史里偶然出现一次触发短语(比如把规则原文引用了一遍)
    // 就会让此后每条请求都改道,而且是永久性的——历史每轮都重发。实测踩过。
    // 压缩类请求的指令就在最后一条消息里,照旧命中。只在真有 when.body 规则时才拼。
    let routeLower;
    const bodyText = () => routeLower ?? (routeLower = bodyRouteText(body).toLowerCase());
    const resolved = resolveRoute(modelIn, {
      session: ident.key, ua: req.headers['user-agent'], token: clientToken(req), bodyText,
    }, ep.app);
    // 单一目标停用 → 明确分型(池会自动跳过停用成员,不会落到这)
    if (resolved.members.length === 1 && resolved.members[0].provider.enabled === false)
      return protoError(res, ep.app, 503, 'provider_disabled_error', `路由命中的渠道 "${resolved.members[0].provider.name}" 已停用`);
    // chat 协议客户端只能落到 chat 上游;responses 客户端两种上游都能落(chat 上游由代理翻译)
    let members = resolved.members;
    if (ep.kind === 'chat/completions' && members.length) {
      const chatOnly = members.filter(m => wireOf(m.provider, ep.app) === 'chat');
      if (!chatOnly.length) return protoError(res, ep.app, 400, 'wire_api_mismatch_error',
        '路由命中的 Codex 渠道都是 responses 协议,收不了 /v1/chat/completions;把渠道 wire_api 改成 chat,或让客户端改用 /v1/responses');
      members = chatOnly;
    }
    if (!members.length) return protoError(res, ep.app, 503, 'no_route_error', resolved.slot
      ? `槽位 "${resolved.slot}" 的别名 "${modelIn}" 已无可用渠道:绑定的渠道可能已被删除,请在控制台重新选择槽位目标`
      // 命中了规则、但规则里的目标渠道查不到:直说哪条规则指向了哪个已删渠道。
      // 报成"没有匹配的路由"会让用户以为规则没生效,跑去翻一遍找不到问题。
      : resolved.ghosts && resolved.ghosts.length
      // 兜底路由没有 rule(它本身就是 rule=null),别去读它的 id
      ? `模型 "${modelIn}" 命中的${resolved.rule ? `路由规则 ${resolved.rule.id}` : '兜底路由'}绑定的渠道已不存在（${resolved.ghosts.map(g => `${g.where}=${g.id}`).join('、')}）。请在控制台 http://127.0.0.1:${UI_PORT} 的「路由」页重新选择目标渠道`
      : ep.app === 'codex'
      ? `模型 "${modelIn}" 没有匹配的 Codex 渠道。请在控制台 http://127.0.0.1:${UI_PORT} 的「路由」页为它配目标(要选 Codex 组渠道)`
      : `模型 "${modelIn}" 没有匹配的路由,或路由未绑定 Claude 渠道。请在控制台 http://127.0.0.1:${UI_PORT} 配置路由`);

    // 本会话锁定的渠道优先,其余池成员依次作后备(只在还没给客户端写字节时才会换)
    // 内容分流命中的请求不参与会话粘性:它只代表"这一条请求"走那条路,不代表对话换了渠道
    const target = resolved.content
      ? { member: members[0], sticky: false, rebind: false }
      : resolveSessionTarget(resolved.rule, members, ident.key, label, ident.kind, ep.app, resolved.strategy);
    const sess = sessionEntry(ident.key, ident.kind, members, label, ep.app);
    const wasSticky = target.sticky && !target.rebind;
    const ordered = [target.member]
      .concat(members.filter(m => m.provider.id !== target.member.provider.id))
      .slice(0, Math.max(1, MAX_ATTEMPTS));

    // 识图备选:图片默认原样透传。09-16 实测 chat 桥认图(wire-chat.js 转 image_url,同线上的
    // deepseek-flash 直接读出了图里的公式),原来无条件改写是把能看图的链路按"看不了"办,还白搭
    // 一次 grok-vision 往返。现在只在**上游真的拒了这次带图请求**时才把图换成指路文本,在原地
    // 重打一次——渠道本身是好的,换渠道照样拒,grok-vision 是这条路唯一的出口。
    // responses 线原生转 input_image,不参与。
    let pendingRelay = (IMAGE_RELAY_ON && ep.app === 'claude' && wireOf(ordered[0].provider, ep.app) !== 'responses')
      ? imageRelay.count(body) : 0;
    // 落盘换指路文本。返回是否已改写(改写一次就清零,失败重试不会套娃)。
    const relayInstead = status => {
      if (!pendingRelay) return false;
      const n = imageRelay.rewrite(body);
      pendingRelay = 0;
      if (!n) return false;
      console.log(`[vision-relay] 上游 HTTP ${status} 拒绝带图请求,${n} 张图改为指路文本重试 → ${imageRelay.INBOX} (session ${sessionKeyOf(ident.key)})`);
      clearAttemptTimers();
      return true;
    };

    const started = Date.now();
    const rawLen = chunks.reduce((n, c) => n + c.length, 0);
    // 端到端总预算:从客户端请求到达起算,**流式也一样管**。以前流式只有"字节间空闲"
    // 一条约束,慢慢滴的流能一直拖着;而客户端 300s 早就放弃了,我们还在替一条没人接收的
    // 响应占着上游连接和渠道额度。这里是整个预算的最外层。
    // 预算随请求体放大:大上下文压缩请求上游实测 224~286s 才跑完,固定 240s 掐断时上游
    // 照样计费(渠道面板实测每发 $0.94~0.99),等于白烧。按体积≈每 token 放 2ms、封顶
    // 再加 10 分钟;客户端真断开由 res.on('close') 立刻掐,放宽不会替没人接收的请求烧额度。
    // 在这里算好绝对时刻:等响应头的那一段也要被它夹住(见 tryCandidate 的首字节硬定时器)
    const deadlineMs = TOTAL_DEADLINE_MS + Math.min(600000, Math.ceil(rawLen / 4) * 2);
    const deadlineAt = started + deadlineMs;
    // 转换到 responses 上游时,同一渠道内允许的轮换重试次数(见 CONV_RETRIES)
    let convRetries = 0;
    // 真正打出去的 HTTP 请求数。以前日志记的是"第几个候选渠道"(i+1),同渠道内的换 key
    // 重试(以及带图改写重打)不计数,于是 MIXR_MAX_ATTEMPTS=1 + MIXR_CONV_RETRIES=3
    // 实际发了 4 次请求、日志却写 attempts=1——审计时按日志算不出真实调用量
    let netAttempts = 0;
    // 一次请求最多允许几次上游调用。上界是实测出来的,不是两个旋钮相乘:
    //   候选渠道最多试 MAX_ATTEMPTS 个;换 key 重试的 convRetries 是**整条请求共用一个**
    //   计数器(不是每渠道一个),所以总共再加 CONV_RETRIES 次;带图被拒的改写重打是一次性的
    //   (relayInstead 改写后立刻清零,不会套娃),再加 1。
    //   实测(3 个候选、全 500):MA=3/CR=3 → 6 次 = MA+CR;MA=1/CR=3 → 4 次;带图再 +1。
    // 用乘法当上界是错的:MA=3/CR=3 会算出 12,既是虚高(真实最多 6),又会在 CR=0 时
    // 把带图那次合法的改写重打拦掉(实测 MA=3/CR=0/带图被这个闸门误杀)。
    const maxUpstreamCalls = Math.max(1, MAX_ATTEMPTS) + Math.max(0, CONV_RETRIES) + 1;
    const capWhy = `已达本次请求的上游调用上限(${maxUpstreamCalls} 次:候选渠道最多 ${Math.max(1, MAX_ATTEMPTS)} + 换 key 重试 ${Math.max(0, CONV_RETRIES)} + 带图改写重打 1)`;
    const entry = { ts: new Date().toISOString(), app: ep.app, provider: '', model_in: modelIn, model_out: '',
      session: sessionKeyOf(ident.key), session_kind: ident.kind, rule: (resolved.rule && resolved.rule.id) || 'default',
      pool: members.length, strategy: resolved.strategy, sticky: wasSticky, attempts: 0, failover: false,
      in: 0, out: 0, cache_read: 0, ms: 0, status: 0, stream: !!body.stream,
      kind: ep.kind, wire: '', err: '', err_class: '' };

    // 单次请求的收尾:计数入会话、写日志、收响应(所有终止路径都走这里,避免漏记)
    let finalized = false;
    // 已提交的 SSE 响应定期补一行注释:客户端按"多久没收到字节"判本地超时,上游慢慢推理时
    // 这条通道会一直沉默,补一行它就知道连接还活着(注释行是标准 SSE,客户端会跳过)。
    // **只在响应真的提交给客户端之后才启动**——提交前写哪怕一个字节,都会毁掉"一个字节都没写给
    // 客户端就整条重试"的前提。所以这里不做轮询判断(getHeader 在响应头发出后就取不到了),
    // 而是在每个提交点上显式 startKeepAlive()。
    let keepAliveTimer = null;
    const stopKeepAlive = () => { if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; } };
    const startKeepAlive = () => {
      if (!SSE_KEEPALIVE_MS || keepAliveTimer) return;
      keepAliveTimer = setInterval(() => {
        if (finalized || res.writableEnded || res.destroyed) return stopKeepAlive();
        try { res.write(': keep-alive\n\n'); } catch { stopKeepAlive(); }
      }, SSE_KEEPALIVE_MS);
      if (keepAliveTimer.unref) keepAliveTimer.unref(); // 兜底计时器不该成为进程退不出去的理由
    };
    const finalize = () => {
      if (finalized) return;
      finalized = true;
      stopKeepAlive();
      sess.reqs = (sess.reqs || 0) + 1;
      sess.inTok = (sess.inTok || 0) + (entry.in || 0);
      sess.outTok = (sess.outTok || 0) + (entry.out || 0);
      sess.lastUsed = Date.now();
      saveSessionsSoon();
      logRequest(entry);
    };
    const sendErr = (status, type, message, errClass) => {
      entry.status = status;
      if (errClass) entry.err_class = errClass;
      if (!res.headersSent) protoError(res, ep.app, status, type, message);
      else { try { res.end(); } catch {} }
    };
    // 客户端断开(ESC 取消/进程退出):掐掉在途的上游请求并按取消收尾——
    // 不烧已无人接收的渠道额度,也不把客户端取消算成渠道失败;正常完成后 finalized 已置位,这里自然短路
    let clientClosed = false, activeReq = null, activeRes = null, releaseCurrent = null;
    // 端到端总预算已经用尽:后面的重试/换渠道都不许再打上游,收尾按 timeout 记
    let deadlineHit = false;
    // 当前这一次尝试的看门狗计时器。放弃本次尝试去重试时必须先清掉,否则它会在 240s 之后
    // 对一条早已收尾的请求开火,把好端端的成功条目改写成 timeout(还会钉住事件循环)。
    let activeTimers = null;
    const clearAttemptTimers = () => {
      if (!activeTimers) return;
      clearTimeout(activeTimers.bodyTimer); clearTimeout(activeTimers.deadlineTimer);
      activeTimers = null;
    };
    res.on('close', () => {
      // writableFinished=响应已正常写完,只是 close 事件走 nextTick 先到了(它比 promise
      // 微任务还早)。这里若不放行,每条转换流的成功都会被记成 499 client closed + usage 0
      if (finalized || res.writableFinished) return;
      clientClosed = true;
      clearAttemptTimers();
      if (releaseCurrent) releaseCurrent('cancelled');
      try { if (activeReq) activeReq.destroy(); } catch {}
      try { if (activeRes) activeRes.destroy(); } catch {}
      entry.status = entry.status || 499;
      entry.err = entry.err || 'client closed';
      entry.err_class = 'cancelled';
      entry.ms = Date.now() - started;
      finalize();
    });

    function tryCandidate(i) {
      // 端到端总预算已经用尽(客户端那条响应早已收尾):再打上游只是替没人要的请求烧额度
      if (deadlineHit) return;
      // 总调用上限:候选渠道用尽后还有同渠道重试,两条路径都归这一个闸门管
      if (netAttempts >= maxUpstreamCalls) {
        const last = ordered[Math.min(i, ordered.length - 1)] || {};
        console.log(`[attempt-cap] ${capWhy}(provider ${(last.provider && last.provider.name) || '?'}, session ${sessionKeyOf(ident.key)})`);
        entry.ms = Date.now() - started;
        entry.err = entry.err || capWhy;
        entry.err_class = entry.err_class || 'too_many_attempts';
        entry.status = entry.status || 502;
        finalize();
        return sendErr(entry.status, 'api_error', `上游请求失败: ${capWhy}`, 'too_many_attempts');
      }
      netAttempts++;
      const member = ordered[i];
      const provider = member.provider;
      const wire = wireOf(provider, ep.app);
      // claude 客户端落到 responses/chat 型渠道:本进程内翻译
      // (lib/wire-responses.js 翻 Responses,lib/wire-chat.js 翻 Chat Completions)
      const conv = (wire === 'responses' || wire === 'chat') && ep.kind === 'messages';
      const sessKey = sessionKeyOf(ident.key);
      // 本次尝试的熔断许可:请求到达终态(成功/失败/取消)时归还,半开探测名额不泄漏
      const breaker = health.acquire(provider.id);
      const releaseBreaker = (outcome, error = '', status = 0) => {
        if (breaker) breaker(outcome, error, status);
      };
      releaseCurrent = releaseBreaker;
      // count_tokens 在 responses 线上没有对应端点,本地按体积估一个(与旧转换代理同口径)
      if (ep.kind === 'count_tokens' && wire !== 'anthropic') {
        releaseBreaker('success', '', 200);
        entry.attempts = netAttempts; entry.provider = provider.name;
        entry.model_out = member.model || modelIn; entry.wire = wire; entry.status = 200;
        entry.in = Math.max(1, Math.ceil(rawLen / 4));
        // 耗时不能漏:同函数其它每个终态都赋了 entry.ms,只有这条本地估算的成功路径没赋,
        // 于是这一类请求在日志与控制台统计里的耗时是空的,分位数也少了一批样本
        entry.ms = Date.now() - started;
        finalize();
        if (res.headersSent) return;
        res.writeHead(200, {
          'Content-Type': 'application/json', 'x-mixrouter-app': ep.app,
          'x-mixrouter-provider': safeHeader(provider.name), 'x-mixrouter-model': safeHeader(member.model || modelIn),
          'x-mixrouter-session': safeHeader(sessKey),
        });
        return res.end(JSON.stringify({ input_tokens: entry.in }));
      }
      // 发往上游的请求形状:anthropic 直通与两条翻译线(conv 在转换层写死、chat 桥在
      // responsesToChat 里写死)一律转成流式——非流上游要等整篇生成完才发响应头,大上下文
      // 压缩类请求(Claude Code 的 auto-compact 正是非流+全量历史)会稳定撞首字节超时再被
      // 客户端重试,而上游照常跑完照常扣费,requests.jsonl 里 123 发全挂在首字节超时就是这么
      // 来的。responses/chat 直通维持客户端原形状。
      const upstreamStream = ((wire === 'anthropic' && ep.kind === 'messages') || conv || (wire === 'chat' && ep.kind === 'responses')) ? true : !!body.stream;
      // 存量脏凭据:控制台的写入闸门是后加的,已经躺在 providers.json 里的换行 Key 还可能被
      // 转发到。**不要**悄悄把它洗干净再发出去——那样上游只会回一个没头没脑的 401,用户看到
      // 的是"Key 失效了",而真正的原因是数据里有控制字符。明确报出来,并说清去哪修。
      // (不能就这么发出去:transport.request 会同步抛,吞掉整条请求。见下面那个 try)
      if (hasCtlChar(provider.api_key)) {
        releaseBreaker('rejected', '', 0);
        if (i + 1 < ordered.length) { entry.failover = true; return tryCandidate(i + 1); }
        entry.ms = Date.now() - started;
        entry.status = 502;
        entry.err = `渠道 ${provider.name} 的 API Key 含换行或控制字符,无法发送`;
        entry.err_class = 'bad_credential';
        finalize();
        return sendErr(502, 'api_error',
          `上游 ${provider.name} 的 API Key 含换行或控制字符,请求无法发出。请到控制台 http://127.0.0.1:${UI_PORT} 重新粘贴该渠道的 API Key`, 'bad_credential');
      }
      const headers = wire === 'anthropic' ? buildUpstreamHeaders(provider, req) : buildOpenAiHeaders(provider, req, upstreamStream);
      // [1M] 后缀与 beta 头只对 Anthropic 上游有意义;Responses 上游收的是裸名
      const model = wire === 'anthropic' ? applyModel(member.model || modelIn, headers) : wireResponses.stripModelSuffix(member.model || modelIn);
      // 槽位级工具剥离(见 lib/tool-filter.js):命中槽位配了 dropTools 就从**出站 body**里
      // 删掉这些工具。位置必须在 outBody 之前——五种 wire 分支共用同一个 body,这里删一次
      // 就全覆盖;放到各分支里写就要写五遍,漏一处就是"某条线上主链还有 Bash"。
      // body 是整条请求共用的对象,failover 复用同一对象:apply 是幂等的,第二轮返回 0,
      // entry.tools_dropped 不会被重复计数(只记第一次真删掉的数量)。
      const slotCfg = resolved.slot ? ((slotMap.claude || {})[resolved.slot] || null) : null;
      if (slotCfg && Array.isArray(slotCfg.dropTools) && slotCfg.dropTools.length) {
        const dropped = toolFilter.apply(body, slotCfg.dropTools);
        if (dropped) entry.tools_dropped = (entry.tools_dropped || 0) + dropped;
      }
      // prompt_cache_key 的渠道亲和(new-api 系)只对 responses 线有意义,chat 线没有这个概念
      const convKey = conv && wire === 'responses' ? convCacheKey(sessKey, provider.id, convCacheGen(sessKey, provider.id)) : '';
      // 转换线的诊断计数:客户端到底把 thinking 回传了没有。deepseek 系 responses 上游要求
      // 历史里每个 function_call 都带着 reasoning_text,缺了就是整包 400——两个数进
      // requests.jsonl,下次再出这种 400 时一眼能看出是不是客户端没回传(think=0),还是
      // 回传了但转换/位置不对(think>0 还 400)。
      const convStats = {};
      // 上游是 Codex 型通道时按 Codex 客户端的样子说话(claude-cli 的 UA 会被这类网关另眼看待);
      // chat 型网关走 buildOpenAiHeaders 的默认 UA,不需要这层伪装
      if (conv && wire === 'responses') headers['User-Agent'] = safeHeader(provider.ua) || DEFAULT_UA_CODEX;
      const outBody = (wire === 'chat' && ep.kind === 'responses')
        ? JSON.stringify(responsesToChat({ ...body, model }, provider))
        : (wire === 'chat' && ep.kind === 'messages')
        ? JSON.stringify(wireChat.anthropicToChat({ ...body, model }))
        : conv
        ? JSON.stringify(wireResponses.anthropicToResponses({ ...body, model }, { promptCacheKey: convKey, stats: convStats }))
        : wire === 'anthropic' && ep.kind === 'messages'
        ? JSON.stringify({ ...body, model, stream: true }) // 见 upstreamStream 注释:非流客户端由响应侧攒整包回
        : JSON.stringify({ ...body, model });
      if (conv) { entry.think = convStats.think || 0; entry.reasoning = convStats.reasoning || 0; }
      entry.attempts = netAttempts;
      entry.provider = provider.name;
      entry.model_out = model;
      entry.wire = wire;

      const upstream = new URL(provider.base_url);
      const transport = upstream.protocol === 'https:' ? https : http;
      let done = false;
      // 本次尝试等响应头的预算:按发往上游的形状算(见 upstreamStream)——恒流式后上游一
      // 接受就发头,给短预算即可;「等整篇生成完才发头」的形状只剩 responses/chat 直通才有可能
      const firstHeaderMs = firstHeaderTimeoutFor(upstreamStream);
      // 还有后备渠道时,把这次失败记到冷却里再换下一个
      const nextOrFail = (reason, errMsg, errClass) => {
        // 本次尝试作废:先把它的看门狗(含头阶段那个)拆掉,再去打下一个渠道。
        // 漏拆的头阶段定时器会在 deadlineAt 到点后对一个早已收尾的请求开火
        clearAttemptTimers();
        // 客户端已断开:重试没有意义,也别把取消算成渠道失败
        if (clientClosed) {
          if (!finalized) {
            entry.status = 499; entry.err = errMsg || 'client closed'; entry.err_class = 'cancelled';
            entry.ms = Date.now() - started; finalize();
          }
          return;
        }
        markCooldown(provider.id, reason);
        releaseBreaker('failure', errMsg, reason || 0);
        entry.err_class = errClass || errorClass(reason || 0, '') || 'network_error';
        if (i + 1 < ordered.length) { entry.failover = true; return tryCandidate(i + 1); }
        entry.ms = Date.now() - started; entry.err = errMsg;
        entry.status = entry.status || 502;
        finalize();
        sendErr(entry.status, 'api_error', `上游 ${provider.name} 请求失败: ${errMsg}`, entry.err_class || 'upstream_server');
      };
      // 等响应头这一段也要被端到端总预算夹住。以前总 deadline 的定时器只在**拿到响应头之后**
      // 才创建,于是这一段只剩 socket timeout:而它是空闲超时,上游每来一个字节就重置一次
      // (实测每 20ms 补一个未结束的响应头字节,就能把预算拖过一倍以上),客户端最后只能自己
      // 取消,日志记成 499 client closed 而不是真实的 timeout——设备和服务两端都白等。
      // 现在头阶段用同一个绝对时刻 deadlineAt 兜底,响应头一到就交给体阶段的定时器接力。
      const headerDeadline = setTimeout(() => {
        if (done) return; // 响应头已经回来了,体阶段的 deadlineTimer 接手
        done = true;
        deadlineHit = true;
        entry.status = 504;
        entry.err = entry.err || `超出端到端总预算(${Math.round(deadlineMs / 1000)}s)`;
        entry.err_class = entry.err_class || 'timeout';
        // 熔断许可必须在这里归还:半开探测名额不还,这个渠道会永远卡在不可用
        releaseBreaker('failure', entry.err, 0);
        try { creq.destroy(new Error('timeout: 端到端总预算用尽')); } catch {}
        entry.ms = Date.now() - started;
        finalize();
        if (!res.headersSent) sendErr(504, 'api_error', `上游 ${provider.name} 超出端到端总预算`, 'timeout');
        else if (!res.writableEnded) { try { res.end(); } catch {} }
      }, Math.max(1, deadlineAt - Date.now()));
      if (headerDeadline.unref) headerDeadline.unref();
      activeTimers = { bodyTimer: null, deadlineTimer: headerDeadline };
      // transport.request 会**同步**抛:请求头里混进控制字符(渠道 Key 是从控制台抄进来的,
      // 粘贴时带个换行太容易了)、hostname 非法等等。它抛在这里就等于这一次请求凭空消失——
      // 不走 nextOrFail、不写日志、不还熔断名额,客户端干等到自己的超时,而日志里一个字都没有。
      // 落进 catch 后走正常的失败链路:换下一个候选,或按网络错误如实收尾。
      let creq;
      try {
        creq = transport.request({
        protocol: upstream.protocol, hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
        path: joinUpstreamPath(upstream.pathname, upstreamPathOf(wire, ep)),
        method: 'POST', headers,
        agent: upstreamAgent(upstream.protocol),
        // 首字节(响应头)超时;流式与非流式预算不同(见 firstHeaderTimeoutFor),
        // 之后再由空闲看门狗、非流式 body 计时和端到端总 deadline 兜住
        timeout: firstHeaderMs,
      }, cres => {
        if (done) return;
        clearTimeout(headerDeadline); // 头阶段结束,接下来由体阶段的 deadlineTimer 接力
        activeTimers = null;
        activeRes = cres;
        // 带图请求被上游拒了:先把图换成指路文本在原地重打一次,再谈换渠道/报错。
        // 这条渠道对别的请求是好的,拒的只是这个载荷,换渠道照样拒——grok-vision 是唯一出口。
        // 429 除外(限流跟载荷无关,换文本没用);rejected 不计熔断:渠道答了话,不算它故障。
        if (cres.statusCode >= 400 && cres.statusCode !== 429 && relayInstead(cres.statusCode)) {
          done = true;
          cres.resume(); // 排水丢弃,避免占住 socket
          releaseBreaker('rejected', '', cres.statusCode);
          return tryCandidate(i);
        }
        // 上游整体性故障(5xx / 限流)时,趁还没给客户端写任何字节重来:
        // 转换场景先在同一个渠道里换一代 prompt_cache_key(坏上游渠道会被亲和钉住),
        // 次数用完再换池里的下一个渠道
        if ((cres.statusCode >= 500 || cres.statusCode === 429) && ((conv && convRetries < CONV_RETRIES) || i + 1 < ordered.length)) {
          done = true;
          cres.resume(); // 排水丢弃,避免占住 socket
          // 这次尝试作废,先拆掉它的看门狗再去打下一个渠道
          clearAttemptTimers();
          // 换 cache 代际只对 responses 线有意义(new-api 的渠道亲和);chat 线原样重打一次
          if (conv && convRetries < CONV_RETRIES) { convRetries++; if (wire === 'responses') rotateConvCacheGen(sessKey, provider.id); releaseBreaker('failure', `http ${cres.statusCode}`, cres.statusCode); return tryCandidate(i); }
          return nextOrFail(cres.statusCode, `HTTP ${cres.statusCode}`);
        }
        done = true;
        entry.status = cres.statusCode;
        // 非重试类 HTTP 错误证明渠道连通/鉴权在正常工作,记为失败冷却但熔断不累计
        if (cres.statusCode >= 400) {
          markCooldown(provider.id, cres.statusCode);
          entry.err_class = errorClass(cres.statusCode, '');
          releaseBreaker('rejected', '', cres.statusCode);
        } else {
          releaseBreaker('success', '', cres.statusCode);
        }
        entry.sticky = wasSticky && !entry.failover;
        // 落到这个渠道就把它记进会话(含失败转移后重新绑定),后续请求继续粘它。
        // 槽位请求例外:一条 haiku 起标题请求就把整个对话挪到槽位渠道的话,下一条主模型请求
        // 会跟着跑偏,同一对话内的 prompt 缓存被打断(与 README 的承诺相反)。
        if (cres.statusCode < 400 && !resolved.content && !resolved.slot && (sess.providerId !== provider.id || entry.failover)) {
          sess.providerId = provider.id; sess.model = model;
          sess.ruleId = (resolved.rule && resolved.rule.id) || 'default';
        }
        const ct = String(cres.headers['content-type'] || 'application/json');
        const isSse = ct.includes('text/event-stream');
        // 非流式总超时:从拿到响应头起算,整个 body 拖过上限就掐断
        const bodyTimer = !isSse && NONSTREAM_TOTAL_TIMEOUT_MS ? setTimeout(() => {
          try { cres.destroy(new Error('body timeout')); } catch {}
        }, NONSTREAM_TOTAL_TIMEOUT_MS) : null;
        // 端到端总 deadline 的**体阶段**:同一段预算在等响应头时已由 headerDeadline 兜过,
        // 这里接着管"响应头已到、body 还没结束"的那一段。deadlineMs/deadlineAt 在请求入口就算好
        const deadlineTimer = deadlineMs ? setTimeout(() => {
          if (responseDone || convRetrying) return;
          deadlineHit = true;
          // 先把自己钉进日志:后面 relay / upstreamDead 的收尾都用 || 兜底,不会覆盖真实原因
          entry.err = entry.err || `超出端到端总预算(${Math.round(deadlineMs / 1000)}s)`;
          entry.err_class = entry.err_class || 'timeout';
          try { cres.destroy(new Error('timeout: 端到端总预算用尽')); } catch {}
          // 还没提交给客户端就直接给一条明确的 504,别让它耗到自己的本地超时
          if (!res.headersSent) {
            upstreamDead(entry.err, 'timeout', { status: 504, message: '超出端到端总预算' });
          }
        }, Math.max(1, deadlineAt - Date.now())) : null;
        // 看门狗只是兜底,不该成为"进程还不能退出"的理由(测试里漏清就会挂满整个总预算)
        if (bodyTimer && bodyTimer.unref) bodyTimer.unref();
        if (deadlineTimer && deadlineTimer.unref) deadlineTimer.unref();
        activeTimers = { bodyTimer, deadlineTimer };
        const finishEntry = u => {
          if (bodyTimer) clearTimeout(bodyTimer);
          if (deadlineTimer) clearTimeout(deadlineTimer);
          entry.ms = Date.now() - started;
          if (u) { entry.in = u.in || 0; entry.out = u.out || 0; entry.cache_read = u.cache_read || 0; }
          if (!entry.err_class && entry.status >= 400) entry.err_class = errorClass(entry.status, '');
          finalize();
        };
        const outHeaders = {
          'Content-Type': ct,
          'x-mixrouter-app': ep.app,
          'x-mixrouter-provider': safeHeader(provider.name),
          'x-mixrouter-model': safeHeader(model),
          'x-mixrouter-session': safeHeader(sessionKeyOf(ident.key)),
        };
        // 流式空闲看门狗:上游发完响应头后长时间不出数据就掐断,不让客户端干等
        let idleTimer = null;
        // 响应体是否已完整结束;上面的 done 只表示"本次尝试已归属",响应转发可以还没走完
        let responseDone = false;
        // 转换重试会主动销毁当前上游流,那不是夭折(见下方 conv 分支)
        let convRetrying = false;
        const armIdle = () => {
          if (!isSse || !STREAM_IDLE_TIMEOUT_MS) return;
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            if (responseDone) return;
            try { cres.destroy(new Error('stream idle timeout')); } catch {}
          }, STREAM_IDLE_TIMEOUT_MS);
        };
        const disarmIdle = () => { clearTimeout(idleTimer); idleTimer = null; };
        // 上游响应中途夭折(空闲/总超时、连接重置):补记日志并掐断客户端响应,别让它干等
        const upstreamDead = (why, errClass, opts) => {
          if (responseDone || convRetrying) return;
          responseDone = true;
          entry.err = entry.err || String(why);
          entry.err_class = entry.err_class || errClass;
          const status = (opts && opts.status) || 502;
          const what = (opts && opts.message) || '响应中断';
          // 客户端真正拿到的状态码必须在写日志**之前**落进 entry。
          // 以前这里 finishEntry() 先跑,sendErr() 后跑:entry.status 还停在上面那句
          // entry.status = cres.statusCode(常常是 200),于是 requests.jsonl 里记着
          // "status":200 而客户端手里是 502。requests.jsonl 是渠道健康/用量审计的唯一
          // 依据,这等于让上游看起来比实际健康,把一整类客户端可见的故障埋掉。
          entry.status = status;
          // 熔断许可兜底归还。正常路径上它已经在响应头到达时归还过(200 记 success、
          // 4xx 记 rejected),而 acquire 返回的 releaser 是幂等的,所以这里平时是空操作;
          // 留着是为了万一将来有哪条路径把响应头那段跳过去了,半开探测名额也不会泄漏
          // ——名额不还,这个渠道会永远卡在不可用,只能靠控制台手动 reset。
          // 客户端主动断开时 res.on('close') 已按 'cancelled' 归还,同样不会重复计数。
          if (releaseCurrent) releaseCurrent('failure', String(why), 0);
          finishEntry();
          if (!res.headersSent) sendErr(status, 'api_error', `上游 ${provider.name} ${what}: ${why}`, errClass);
          else if (!res.writableEnded) { try { res.end(); } catch {} }
        };
        cres.on('data', armIdle);
        cres.on('end', () => { responseDone = true; disarmIdle(); });
        cres.on('close', () => {
          disarmIdle();
          // 转换重试的销毁:close 先于 promise 微任务里的重试标记到达,推到下一拍再判
          setImmediate(() => upstreamDead('连接中断', 'network_error'));
        });
        cres.on('error', e => {
          disarmIdle();
          const why = e.code || e.message;
          setImmediate(() => upstreamDead(why, e.code ? errorClass(0, e.code) : (/timeout/i.test(String(why)) ? 'timeout' : 'network_error')));
        });
        armIdle();

        // responses 客户端 + chat 上游 = 现场翻译(错误体已是 OpenAI 形状,原样透传)
        if (wire === 'chat' && ep.kind === 'responses') {
          if (cres.statusCode >= 400) {
            const parts = [];
            cres.on('data', c => parts.push(c));
            cres.on('end', () => {
              const text = Buffer.concat(parts).toString('utf8');
              // 同 anthropic 线:上游给的原因要落进日志,否则只剩一个光秃秃的状态码
              entry.err = `HTTP ${cres.statusCode}: ${String(text).slice(0, 400).trim() || '(空响应体)'}`;
              finishEntry(extractUsageOpenAI('chat', text));
              if (!res.headersSent) { try { res.writeHead(cres.statusCode, outHeaders); res.end(text); } catch {} }
              else { try { res.end(); } catch {} }
            });
            return;
          }
          if (isSse) {
            streamChatAsResponses(cres, res, model, u => {
              entry.in = u.input_tokens || 0;
              entry.out = u.output_tokens || 0;
              entry.cache_read = (u.input_tokens_details && u.input_tokens_details.cached_tokens) || 0;
            }, outHeaders);
            cres.on('end', () => finishEntry());
          } else {
            const parts = [];
            cres.on('data', c => parts.push(c));
            cres.on('end', () => {
              const text = Buffer.concat(parts).toString('utf8');
              let resp = null;
              try { resp = chatJsonToResponses(JSON.parse(text), model); } catch { /* 上游给了非 JSON,原样透传 */ }
              finishEntry(extractUsageOpenAI('chat', text));
              if (!res.headersSent) {
                try {
                  // 客户端要的是流、上游却整包回 JSON:摊成 SSE 序列发出去,别让 Codex 干等
                  if (resp && body.stream !== false) emitResponsesSse(res, resp, outHeaders);
                  else { res.writeHead(200, outHeaders); res.end(resp ? JSON.stringify(resp) : text); }
                } catch {}
              }
            });
          }
          return;
        }
        // claude 客户端 + chat 上游 = 现场翻译(响应/SSE 翻回 Anthropic,错误也翻成 Anthropic 形状)
        if (wire === 'chat' && ep.kind === 'messages') {
          if (cres.statusCode >= 400) {
            const parts = [];
            cres.on('data', c => parts.push(c));
            cres.on('end', () => {
              const text = Buffer.concat(parts).toString('utf8');
              let msg = text;
              try {
                const j = JSON.parse(text);
                const e = j.error;
                msg = (e && (e.message || (typeof e === 'string' ? e : JSON.stringify(e)))) || j.message || text;
              } catch {}
              // 上游给的原因要落进日志,否则事后只剩一个光秃秃的状态码。
              // 必须在 finishEntry() **之前**赋值:它负责把这一条写进 requests.jsonl
              entry.err = `HTTP ${cres.statusCode}: ${String(msg).slice(0, 400)}`;
              finishEntry();
              if (res.headersSent) { try { res.end(); } catch {} return; }
              res.writeHead(cres.statusCode, { ...outHeaders, 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: String(msg).slice(0, 400) } }));
            });
            return;
          }
          if (isSse) {
            // 客户端要非流:上游照发流式,收进内存攒成整包 JSON 再回(见 upstreamStream 注释)。
            // 心跳注释绝不能开:攒包期间真 res 还没写头,塞进一个字节就把非流响应毁了
            const sink = body.stream ? null : wireResponses.memorySink();
            wireChat.relayChatStream(cres, sink ? sink.res : res, model, {
              mayRetry: !res.headersSent && convRetries < CONV_RETRIES, headers: outHeaders,
              onCommit: body.stream ? startKeepAlive : null, // 真提交给客户端了,从这一刻起补心跳
            }).then(r => {
              // 客户端已经走了就别再重打一遍:那是在为没人接收的请求烧渠道额度
              if (r && r.retryable && !clientClosed && !res.destroyed && !deadlineHit) {
                convRetrying = true; convRetries++; entry.attempts = netAttempts;
                clearAttemptTimers(); // 这一发上游已经交给别人的 res,别让它 240s 后再来改这条日志
                return tryCandidate(i);
              }
              // 终态已定,响应体和空闲看门狗都不该再判这一笔(否则夭折会被二次记成连接中断)
              responseDone = true; disarmIdle();
              // 客户端自己断的不算渠道的账(那是取消);上游真夭折才记这一笔
              if (r && r.aborted && !clientClosed) {
                entry.err = entry.err || r.detail || '上游流中断';
                entry.err_class = entry.err_class || 'stream_aborted';
              }
              const u = (r && r.usage) || {};
              let msg = null, parseError = null;
              if (sink && r && !r.aborted) {
                try { msg = wireResponses.collectAnthropicMessage(sink.text()); }
                catch (e) { parseError = e; }
              }
              // 非流客户端:攒下的流只有在完整终态可重建时才回 200;断流、错误事件或损坏的
              // 工具参数统一回 502,不能把残缺 SSE 伪装成成功 JSON。
              // 客户端最终拿到的状态码必须**先**算进 entry 再写日志:以前 finishEntry() 在前、
              // res.writeHead(502) 在后,requests.jsonl 里记着 200 而客户端手里是 502。
              // requests.jsonl 是渠道健康与用量审计的唯一依据,这种倒置会让一整类客户端可见的
              // 故障在日志里直接消失。(chat 转换分支与本分支同构,改动要同步。)
              const willFail = !!(sink && !res.headersSent && !clientClosed && !msg);
              if (willFail || (sink && (parseError || (r && r.aborted)))) {
                entry.status = 502;
                entry.err = entry.err || (parseError && parseError.message) || (r && r.detail) || '上游流中断';
                entry.err_class = entry.err_class || 'stream_aborted';
              }
              finishEntry({
                in: u.input_tokens || 0, out: u.output_tokens || 0,
                cache_read: u.cache_read_input_tokens || 0,
              });
              if (sink && !res.headersSent && !clientClosed) {
                if (!willFail) {
                  res.writeHead(200, { ...outHeaders, 'Content-Type': 'application/json' });
                  try { return res.end(JSON.stringify(msg)); } catch { return; }
                }
                try {
                  res.writeHead(502, { ...outHeaders, 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: entry.err || '上游流中断' } }));
                } catch {}
              }
            });
            return;
          }
          const parts = [];
          cres.on('data', c => parts.push(c));
          cres.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8');
            let msg = null, rerr = null;
            try {
              const j = JSON.parse(text);
              // HTTP 200 里包着 error / 工具参数残缺:回 Anthropic error,
              // 不能翻成一条 content 为空的"正常消息"
              rerr = wireChat.chatErrorOf(j);
              if (!rerr) msg = wireChat.chatToAnthropic(j, model);
            } catch { /* 非 JSON 原样透传 */ }
            if (rerr) {
              entry.status = 502; // 记客户端真正拿到的状态:200 里包着的失败不是成功
              entry.err = rerr.message; entry.err_class = entry.err_class || 'upstream_server';
              finishEntry();
              if (res.headersSent) { try { res.end(); } catch {} return; }
              res.writeHead(502, { ...outHeaders, 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ type: 'error', error: rerr }));
            }
            const u = (msg && msg.usage) || {};
            finishEntry({ in: u.input_tokens || 0, out: u.output_tokens || 0, cache_read: u.cache_read_input_tokens || 0 });
            if (res.headersSent) return;
            try {
              // 客户端要流、上游却整包回 JSON:摊成 Anthropic SSE,别让 Claude Code 干等
              if (msg && body.stream) wireResponses.emitAnthropicSse(res, msg, outHeaders, startKeepAlive);
              else { res.writeHead(200, { ...outHeaders, 'Content-Type': 'application/json' }); res.end(msg ? JSON.stringify(msg) : text); }
            } catch {}
          });
          return;
        }
        // claude 客户端 + responses 上游 = 现场翻译(响应/SSE 翻回 Anthropic,错误也翻成 Anthropic 形状)
        if (conv) {
          if (cres.statusCode >= 400) {
            const parts = [];
            cres.on('data', c => parts.push(c));
            cres.on('end', () => {
              const text = Buffer.concat(parts).toString('utf8');
              let msg = text;
              try {
                const j = JSON.parse(text);
                const e = j.error;
                msg = (e && (e.message || (typeof e === 'string' ? e : JSON.stringify(e)))) || j.message || text;
              } catch {}
              // 上游给的原因要落进日志,否则事后只剩一个光秃秃的状态码。
              // 必须在 finishEntry() **之前**赋值:它负责把这一条写进 requests.jsonl
              entry.err = `HTTP ${cres.statusCode}: ${String(msg).slice(0, 400)}`;
              finishEntry();
              if (res.headersSent) { try { res.end(); } catch {} return; }
              res.writeHead(cres.statusCode, { ...outHeaders, 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: String(msg).slice(0, 400) } }));
            });
            return;
          }
          if (isSse) {
            // 客户端要非流:上游照发流式,收进内存攒成整包 JSON 再回(见 upstreamStream 注释)。
            // 心跳注释绝不能开:攒包期间真 res 还没写头,塞进一个字节就把非流响应毁了
            const sink = body.stream ? null : wireResponses.memorySink();
            wireResponses.relayAnthropicStream(cres, sink ? sink.res : res, model, {
              mayRetry: !res.headersSent && convRetries < CONV_RETRIES, headers: outHeaders,
              onCommit: body.stream ? startKeepAlive : null, // 真提交给客户端了,从这一刻起补心跳
            }).then(r => {
              // 客户端已经走了就别再换 key 重打一遍:那是在为没人接收的请求烧渠道额度
              if (r && r.retryable && !clientClosed && !res.destroyed && !deadlineHit) {
                convRetrying = true; convRetries++; rotateConvCacheGen(sessKey, provider.id); entry.attempts = netAttempts;
                clearAttemptTimers(); // 这一发上游已经交给别人的 res,别让它 240s 后再来改这条日志
                return tryCandidate(i);
              }
              // 终态已定,响应体和空闲看门狗都不该再判这一笔(否则夭折会被二次记成连接中断)
              responseDone = true; disarmIdle();
              // 客户端自己断的不算渠道的账(那是取消);上游真夭折才记这一笔
              if (r && r.aborted && !clientClosed) {
                entry.err = entry.err || r.detail || '上游流中断';
                entry.err_class = entry.err_class || 'stream_aborted';
              }
              const u = (r && r.usage) || {};
              let msg = null, parseError = null;
              if (sink && r && !r.aborted) {
                try { msg = wireResponses.collectAnthropicMessage(sink.text()); }
                catch (e) { parseError = e; }
              }
              // 非流客户端:攒下的流只有在完整终态可重建时才回 200;断流、错误事件或损坏的
              // 工具参数统一回 502,不能把残缺 SSE 伪装成成功 JSON。
              // 客户端最终拿到的状态码必须**先**算进 entry 再写日志:以前 finishEntry() 在前、
              // res.writeHead(502) 在后,requests.jsonl 里记着 200 而客户端手里是 502。
              // requests.jsonl 是渠道健康与用量审计的唯一依据,这种倒置会让一整类客户端可见的
              // 故障在日志里直接消失。(chat 转换分支与本分支同构,改动要同步。)
              const willFail = !!(sink && !res.headersSent && !clientClosed && !msg);
              if (willFail || (sink && (parseError || (r && r.aborted)))) {
                entry.status = 502;
                entry.err = entry.err || (parseError && parseError.message) || (r && r.detail) || '上游流中断';
                entry.err_class = entry.err_class || 'stream_aborted';
              }
              finishEntry({
                in: u.input_tokens || 0, out: u.output_tokens || 0,
                cache_read: u.cache_read_input_tokens || 0,
              });
              if (sink && !res.headersSent && !clientClosed) {
                if (!willFail) {
                  res.writeHead(200, { ...outHeaders, 'Content-Type': 'application/json' });
                  try { return res.end(JSON.stringify(msg)); } catch { return; }
                }
                try {
                  res.writeHead(502, { ...outHeaders, 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: entry.err || '上游流中断' } }));
                } catch {}
              }
            });
            return;
          }
          const parts = [];
          cres.on('data', c => parts.push(c));
          cres.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8');
            let msg = null, rerr = null;
            try {
              const j = JSON.parse(text);
              // HTTP 200 里包着 error / status=failed / 工具参数残缺:回 Anthropic error,
              // 不能翻成一条 content 为空的"正常消息"
              rerr = wireResponses.responsesErrorOf(j);
              if (!rerr) msg = wireResponses.responsesToAnthropic(j, model);
            } catch { /* 非 JSON 原样透传 */ }
            if (rerr) {
              entry.status = 502; // 记客户端真正拿到的状态:200 里包着的失败不是成功
              entry.err = rerr.message; entry.err_class = entry.err_class || 'upstream_server';
              finishEntry();
              if (res.headersSent) { try { res.end(); } catch {} return; }
              res.writeHead(502, { ...outHeaders, 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ type: 'error', error: rerr }));
            }
            const u = (msg && msg.usage) || {};
            finishEntry({ in: u.input_tokens || 0, out: u.output_tokens || 0, cache_read: u.cache_read_input_tokens || 0 });
            if (res.headersSent) return;
            try {
              // 客户端要流、上游却整包回 JSON:摊成 Anthropic SSE,别让 Claude Code 干等
              if (msg && body.stream) wireResponses.emitAnthropicSse(res, msg, outHeaders, startKeepAlive);
              else { res.writeHead(200, { ...outHeaders, 'Content-Type': 'application/json' }); res.end(msg ? JSON.stringify(msg) : text); }
            } catch {}
          });
          return;
        }
        // 同协议直通:Anthropic→Anthropic / responses→responses / chat→chat
        // anthropic 线上游恒流式(见 upstreamStream 注释):客户端要非流时收进内存攒成整包
        // JSON 再回,而不是把非流形状透传给上游吃那 120s 首字节死循环
        // Anthropic 线上游拿 SSE 皮回 4xx/5xx:New API 系网关对 stream=true 的请求就是这么回的
        // (实测 agentrouter.org 额池耗尽:HTTP 402 + content-type text/event-stream,body 却是一坨 JSON)。
        // 照消息流去解析只会得出「缺完整终态」,把真实状态码和上游原因一起吞掉,用户看到的是"接口断了"
        // 而不是"额池没了"。这里照 responses 转换分支的做法,直翻成 Anthropic 错误原样说明。
        if (wire === 'anthropic' && cres.statusCode >= 400) {
          const parts = [];
          cres.on('data', c => parts.push(c));
          cres.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8');
            let detail = text;
            try {
              const j = JSON.parse(text);
              const e = j.error;
              detail = (e && (e.message || (typeof e === 'string' ? e : JSON.stringify(e)))) || j.message || text;
            } catch {}
            const why = String(detail).slice(0, 400).trim() || '(空响应体)';
            // 日志里也得留下上游给的原因。以前这里只发客户端、不写 entry.err,
            // 于是线上 649 条 5xx 里 613 条 err 是空串——事后翻日志只知道"某渠道 500"，
            // 不知道上游说了什么(限流?模型下线?区域故障?),排查等于从零开始。
            // 必须在 finishEntry() **之前**赋值:它负责把这一条写进 requests.jsonl
            entry.err = `HTTP ${cres.statusCode}: ${why}`;
            finishEntry();
            if (res.headersSent) { try { res.end(); } catch {} return; }
            sendErr(cres.statusCode, 'api_error',
              `上游 ${provider.name} 返回 ${cres.statusCode}: ${why}`,
              entry.err_class);
          });
          return;
        }
        if (wire === 'anthropic' && !body.stream && isSse) {
          const sink = wireResponses.memorySink();
          cres.on('data', c => sink.res.write(c));
          cres.on('end', () => {
            let msg = null, parseError = null;
            try { msg = wireResponses.collectAnthropicMessage(sink.text()); }
            catch (e) { parseError = e; }
            const u = (msg && msg.usage) || {};
            // 客户端拿不到 200 时状态码要先落进 entry:sendErr 会改 entry.status,但它跑在
            // finishEntry() 之后,那一条日志已经写完了 —— requests.jsonl 里留着 200,客户端
            // 手里是 502。同 conv 分支,顺序反过来。
            const willFail = !res.headersSent && !msg;
            if (parseError || willFail) {
              entry.status = 502;
              entry.err = entry.err || (parseError && parseError.message) || '响应中断';
              entry.err_class = entry.err_class || 'stream_aborted';
            }
            finishEntry({ in: u.input_tokens || 0, out: u.output_tokens || 0, cache_read: u.cache_read_input_tokens || 0 });
            if (res.headersSent) return;
            if (msg) {
              res.writeHead(200, { ...outHeaders, 'Content-Type': 'application/json' });
              return res.end(JSON.stringify(msg));
            }
            sendErr(502, 'api_error', `上游 ${provider.name} 响应中断: ${entry.err || '缺少完整终态'}`, 'stream_aborted');
          });
          return;
        }
        res.writeHead(cres.statusCode, outHeaders);
        // 到这一步客户端那条响应已经提交,可以开始补心跳了
        if (isSse) startKeepAlive();
        if (isSse) {
          let acc = '';
          cres.on('data', c => { if (acc.length < 1024 * 1024) acc += c.toString('utf8'); res.write(c); });
          cres.on('end', () => { finishEntry(extractUsageFor(wire, acc)); try { res.end(); } catch {} });
        } else {
          const parts = [];
          cres.on('data', c => { parts.push(c); res.write(c); });
          cres.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8');
            const u = extractUsageFor(wire, text);
            // count_tokens 只有输入,别被响应体里别处的数字带偏
            if (ep.kind === 'count_tokens') u.in = Number((text.match(/"input_tokens"\s*:\s*(\d+)/) || [0, 0])[1]);
            finishEntry(u); try { res.end(); } catch {}
          });
        }
      });
      // 见上面 try:transport.request 同步抛时不能把这一次请求吞掉。定时器已经建好,要先拆。
      } catch (e) {
        clearAttemptTimers();
        releaseBreaker('failure', (e && e.code) || (e && e.message) || 'request error', 0);
        if (clientClosed) return;
        return nextOrFail(0, (e && (e.code || e.message)) || '上游请求构造失败', 'network_error');
      }
      activeReq = creq;
      creq.on('timeout', () => {
        if (done) return;
        done = true;
        creq.destroy(new Error('timeout'));
        nextOrFail(0, `首字节超时(${firstHeaderMs >= 1000 ? Math.round(firstHeaderMs / 1000) + 's' : firstHeaderMs + 'ms'})`, 'timeout');
      });
      creq.on('error', e => {
        if (done) return;
        done = true;
        nextOrFail(0, e.code || e.message, e.code ? errorClass(0, e.code) : 'network_error');
      });
      creq.end(outBody);
    }
    tryCandidate(0);
  });
}

// 客户端带来的凭据(可当路由维度用:不同对话配不同 token 即可分流)
function clientToken(req) {
  const a = String(req.headers['authorization'] || '');
  if (a) return a.replace(/^Bearer\s+/i, '').trim();
  return String(req.headers['x-api-key'] || '').trim();
}

// 转发到上游时的请求头:渠道自定义 UA 优先,其次客户端 UA,最后兜底 claude-cli UA
function buildUpstreamHeaders(provider, req) {
  const key = authHeaderValue(provider.api_key);
  const headers = {
    'Content-Type': 'application/json',
    'x-api-key': key,
    'Authorization': 'Bearer ' + key,
    'User-Agent': safeHeader(provider.ua) || safeHeader(req.headers['user-agent']) || DEFAULT_UA,
    'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
  };
  if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'];
  return headers;
}

// 转发到 OpenAI 协议上游时的请求头:只带最小集合(不撒 Anthropic 的 x-api-key / anthropic-* 头)
function buildOpenAiHeaders(provider, req, stream) {
  const headers = {
    'Content-Type': 'application/json',
    'Accept': stream ? 'text/event-stream' : 'application/json',
    'Authorization': 'Bearer ' + authHeaderValue(provider.api_key),
    'User-Agent': safeHeader(provider.ua) || safeHeader(req.headers['user-agent']) || DEFAULT_UA_CODEX,
  };
  if (req.headers.originator) headers['originator'] = safeHeader(req.headers.originator);
  // 会话 id 透传:个别网关按它做上游侧缓存粘性;带的是客户端自己的 id,不含本机信息
  const sid = codexHeaderSessionId(req);
  if (sid) headers['session-id'] = safeHeader(sid);
  return headers;
}

// ---------------------------------------------------------------- 客户端配置切换(cc-switch 式)
// 读客户端配置文件(settings.json 这类)。**读不出来不等于文件是空的**——这一条踩过:
// 原来这里统一是 `try { cfg = JSON.parse(readFileSync(...)) } catch {}`,解析一失败就退回 {}:
//   · 文件带 UTF-8 BOM(Windows 记事本、某些编辑器另存就会加)、带 // 注释、带尾逗号
//     → JSON.parse 抛 → cfg={} → 写回时整个文件只剩我们塞的那几个 env 键。
//     permissions、hooks、statusLine、用户自己的 env 变量全部静默消失,而接口回的是 200,
//     控制台还显示"配置正常"。备份文件是唯一能捡回来的东西。
//   · BOM 本身顺手剥掉:JSON.parse 不认它,但文件内容其实是合法 JSON。
// 现在:能解析就解析;解析不了就**拒绝写入**,把决定权交回用户(调用方负责这一句)。
function readClientConfig(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { return { missing: true, cfg: {} }; }        // 文件不存在:从零建,正常
  const stripped = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  if (!stripped.trim()) return { cfg: {} };               // 空文件/纯空白:同上
  try { return { cfg: JSON.parse(stripped) }; }
  catch (e) {
    throw Object.assign(new Error(
      `${file} 解析失败(${e.message}),为避免把它整个覆盖掉,本次写入已中止。` +
      `请先修好该文件的 JSON(BOM、// 注释、尾逗号都会导致解析失败),或先备份再删掉它`),
      { statusCode: 400 });
  }
}

function backupFile(file) {
  if (!fs.existsSync(file)) return;
  const ts = new Date(); const z = n => String(n).padStart(2, '0');
  const bak = `${file}.bak-mixui-${ts.getFullYear()}${z(ts.getMonth() + 1)}${z(ts.getDate())}-${z(ts.getHours())}${z(ts.getMinutes())}${z(ts.getSeconds())}`;
  fs.copyFileSync(file, bak);
  const dir = path.dirname(file); const base = path.basename(file);
  const olds = fs.readdirSync(dir).filter(f => f.startsWith(base + '.bak-mixui-')).sort();
  for (const f of olds.slice(0, Math.max(0, olds.length - BACKUP_KEEP))) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
}

function switchClaude(p) {
  // 标了 wire_api:'responses'/'chat' 的渠道只挂 Codex/OpenAI 型通道,上游根本没有 /v1/messages:
  // 直连写进去等于把客户端写坏(而且界面上还显示切换成功)。拒绝,让它走路由模式。
  if (wireOf(p, 'claude') !== 'anthropic')
    throw Object.assign(new Error(`该渠道标了 wire_api: ${wireOf(p, 'claude')}(模型只挂在 Codex/OpenAI 型通道上),直连后 Claude Code 的 /v1/messages 必然失败;请改用控制台的「路由模式」经本机代理转发`), { statusCode: 400 });
  let cfg = readClientConfig(CLAUDE_SETTINGS).cfg;
  backupFile(CLAUDE_SETTINGS);
  cfg.env = cfg.env || {};
  cfg.env.ANTHROPIC_BASE_URL = p.base_url;
  cfg.env.ANTHROPIC_AUTH_TOKEN = p.api_key;
  // 槽位模型:渠道里填了才写;没填的槽位若当前是控制台托管的 mixr- 别名,必须清掉——
  // 否则直连时客户端会把 mixr-haiku 当模型名发给真实上游(与路由模式的清理逻辑一致)
  for (const [name, envKey] of Object.entries(CLAUDE_SLOT_ENV)) {
    const v = name === 'main' ? ((p.models && p.models[0]) || '') : ((p.slots && p.slots[name]) || '');
    if (v) cfg.env[envKey] = v;
    else if (String(cfg.env[envKey] || '').startsWith('mixr-')) delete cfg.env[envKey];
  }
  fs.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(cfg, null, 2) + '\n');
  try { fs.chmodSync(CLAUDE_SETTINGS, 0o600); } catch {}
}

// TOML 基本字符串转义
const tomlStr = s => '"' + String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

// 读 config.toml 的顶层键(第一个 [section] 之前的那些)。
// 顶层键允许前导空白(Toml 规范:键值对两侧空白随意),所以这里和写入侧一样用 \s*,
// 否则带缩进的 `  model = "x"` 会被当成没读过,写入时又追加一条同名键。
function codexTopLevel(text, key) {
  let sawSection = false;
  for (const line of String(text || '').split('\n')) {
    if (/^\s*\[/.test(line)) sawSection = true;
    if (sawSection) continue;
    const m = line.match(new RegExp('^\\s*' + key + '\\s*=\\s*"([^"]*)"'));
    if (m) return m[1];
  }
  return '';
}

// 往 ~/.codex/config.toml 写一个渠道 section(外科手术):
//   1) 先整体删掉以前写入的 mixr-* section(用户自己的 section 一律不碰)
//   2) 顶层 model / model_provider 原位替换;没有就插到文件最前
//   3) 追加新 section(沿用本机已验证的 bearer-token 模式,不依赖 auth.json)
function writeCodexConfig({ section, name, base_url, api_key, wire_api, model, keepModel }) {
  let text = '';
  try { text = fs.readFileSync(CODEX_CONFIG, 'utf8'); } catch {}
  backupFile(CODEX_CONFIG);
  const kept = []; let inMixr = false;
  for (const line of text.split('\n')) {
    if (/^\s*\[model_providers\.mixr-/.test(line)) { inMixr = true; continue; }
    if (inMixr && /^\s*\[/.test(line)) inMixr = false;
    if (!inMixr) kept.push(line);
  }
  let sawSection = false, hasModel = false, hasProvider = false, currentModel = '';
  let out = kept.map(line => {
    if (/^\s*\[/.test(line)) sawSection = true;
    // \s* 不能省:原文件带合法缩进的 `  model = "x"` 配 ^model 是匹配不上的,那样会走到下面的
    // head 追加一条新键、旧键原样留着 —— TOML 重复键,输出直接 `Cannot overwrite a value`,
    // 客户端再也读不出配置(切换还返回成功)
    if (!sawSection && /^\s*model\s*=/.test(line)) {
      hasModel = true;
      currentModel = (line.match(/=\s*"([^"]*)"/) || [])[1] || '';
      // 路由模式不改动顶层模型名——路由规则就是按它匹配的
      return `model = ${tomlStr(keepModel && currentModel ? currentModel : model)}`;
    }
    if (!sawSection && /^\s*model_provider\s*=/.test(line)) { hasProvider = true; return `model_provider = ${tomlStr(section)}`; }
    return line;
  });
  const head = [];
  if (!hasModel) head.push(`model = ${tomlStr(model)}`);
  if (!hasProvider) head.push(`model_provider = ${tomlStr(section)}`);
  if (head.length) out = head.concat(out);
  out.push('', `[model_providers.${section}]`,
    `name = ${tomlStr(name)}`,
    `base_url = ${tomlStr(base_url)}`,
    `wire_api = ${tomlStr(wire_api || 'responses')}`,
    'requires_openai_auth = false',
    `experimental_bearer_token = ${tomlStr(api_key)}`);
  fs.mkdirSync(path.dirname(CODEX_CONFIG), { recursive: true });
  fs.writeFileSync(CODEX_CONFIG, out.join('\n').replace(/\n{3,}$/, '\n\n'));
  try { fs.chmodSync(CODEX_CONFIG, 0o600); } catch {}
}

function switchCodex(p) {
  writeCodexConfig({ section: 'mixr-' + p.id, name: p.name, base_url: p.base_url,
    api_key: p.api_key, wire_api: p.wire_api || 'responses',
    model: p.model || (p.models && p.models[0]) || '' });
}

// 路由模式:把客户端指向本机代理,流量开始按路由规则分发
//   Claude Code → settings.json 的 env(模型名/槽位保持不动,路由就靠它匹配)
//   Codex      → config.toml 顶层 model_provider 换成 mixr-router,顶层 model 保持不动
// options.slots = true 时按当前槽位表同步 Claude 的槽位 env:
//   已配置的槽写别名(mixr-…),没配置的槽只清理以前写入过的别名残留,用户手设的真实模型名不动
function switchClaudeRouter(options = {}) {
  let cfg = readClientConfig(CLAUDE_SETTINGS).cfg;
  backupFile(CLAUDE_SETTINGS);
  cfg.env = cfg.env || {};
  cfg.env.ANTHROPIC_BASE_URL = ROUTER_URL;
  cfg.env.ANTHROPIC_AUTH_TOKEN = ROUTER_TOKEN;
  if (options.slots) {
    for (const [name, envKey] of Object.entries(CLAUDE_SLOT_ENV)) {
      const s = (slotMap.claude || {})[name];
      if (s && s.provider) cfg.env[envKey] = slotAlias('claude', name);
      else if (String(cfg.env[envKey] || '').startsWith('mixr-')) delete cfg.env[envKey];
    }
  }
  fs.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(cfg, null, 2) + '\n');
  try { fs.chmodSync(CLAUDE_SETTINGS, 0o600); } catch {}
}
function switchCodexRouter() {
  let text = ''; try { text = fs.readFileSync(CODEX_CONFIG, 'utf8'); } catch {}
  const cur = codexTopLevel(text, 'model');
  const fallback = (store.codex.find(p => p.enabled !== false && p.model) || {}).model || '';
  writeCodexConfig({ section: ROUTER_SECTION, name: `mixrouter(经 :${PROXY_PORT} 路由)`,
    base_url: ROUTER_URL + '/v1', api_key: ROUTER_TOKEN, wire_api: 'responses',
    model: cur || fallback, keepModel: true });
}
function switchRouter(app, options = {}) {
  if (app === 'zcode') return switchZcodeRouter(options);
  if (app === 'codex') return switchCodexRouter();
  if (app === 'claude') return switchClaudeRouter(options);
  throw zcodeConfig.invalid('未知客户端 app');
}

const zcodeModelsOf = p => [...new Set([
  ...(Array.isArray(p.models) ? p.models : []), p.model,
  ...Object.values(p.slots || {}),
].filter(m => typeof m === 'string' && m.trim()).map(m => m.trim()))];

function zcodeSpec(p) {
  const app = providerApp(p.id);
  if (!app) throw zcodeConfig.invalid('渠道不存在');
  if (p.enabled === false) throw zcodeConfig.invalid('渠道已停用，无法注册 ZCode');
  if (!p.api_key) throw zcodeConfig.invalid('渠道未配置 API Key');
  const models = zcodeModelsOf(p);
  if (!models.length) throw zcodeConfig.invalid('渠道没有可用模型，无法注册 ZCode');
  const wire = wireOf(p, app);
  return { target: p.id, base_url: zcodeConfig.baseURL(p.base_url, wire), api_key: p.api_key,
    wire_api: wire, models, model: models[0] };
}

function zcodeRouterSpec(options = {}) {
  if (!zcodeConfig.isObject(options)) throw zcodeConfig.invalid('请求体必须是 JSON 对象');
  const wire = options.wire_api === undefined ? 'anthropic' : options.wire_api;
  if (typeof wire !== 'string' || !Object.hasOwn(zcodeConfig.KINDS, wire)) throw zcodeConfig.invalid('wire_api 必须是 anthropic、responses 或 chat');
  if (options.model !== undefined && (typeof options.model !== 'string' || !options.model.trim()))
    throw zcodeConfig.invalid('model 必须是非空字符串');
  const app = wire === 'anthropic' ? 'claude' : 'codex';
  // Responses can use either OpenAI upstream via the existing responses→chat adapter.
  const usable = p => p && p.enabled !== false && p.api_key &&
    (wire !== 'chat' || wireOf(p, app) === 'chat');
  const models = new Set(storeOf(app).filter(usable).flatMap(zcodeModelsOf));
  // Explicit route/pool model overrides are real configured models too. Never
  // synthesize IDs from substring match patterns (e.g. "opus, sonnet").
  for (const r of [...routes.rules, routes.default || {}]) {
    if (r.enabled === false || !ruleBelongsToApp(r, app)) continue;
    for (const member of poolMembers(r, app)) {
      if (usable(member.provider) && typeof member.model === 'string' && member.model.trim()) models.add(member.model.trim());
    }
  }
  if (!models.size) throw zcodeConfig.invalid('对应协议没有已启用渠道的可用模型');
  const model = options.model === undefined ? [...models][0] : options.model.trim();
  if (!models.has(model)) throw zcodeConfig.invalid('model 不在对应协议的可用模型列表中');
  return { target: ROUTER_ID, base_url: zcodeConfig.baseURL(ROUTER_URL, wire), api_key: ROUTER_TOKEN,
    wire_api: wire, models: [...models], model };
}

function switchZcode(p) { zcodeConfig.writeConfig(zcodeSpec(p)); }
function switchZcodeRouter(options = {}) { zcodeConfig.writeConfig(zcodeRouterSpec(options)); }
function liveZcodeState() {
  return zcodeConfig.liveState(meta => {
    if (!current.zcode || current.zcode !== meta.target) return null;
    if (current.zcode === ROUTER_ID) return zcodeRouterSpec({ wire_api: meta.wire_api, model: meta.model });
    const p = findProvider(current.zcode);
    return p ? zcodeSpec(p) : null;
  }, ROUTER_URL);
}

// 读取客户端当前实际生效的上游(与渠道库比对,给 UI 显示"配置漂移"用)
const trimSlash = s => String(s || '').replace(/\/+$/, '');
function liveState() {
  const live = {};
  // 只读:解析不了就当没有(读不出配置只影响"漂移"提示,不该让整个控制台报错)。
  // 写入路径走 readClientConfig,那里是"解析不了就拒绝写",两边的取舍不同是有意的。
  let cfg = {};
  try { cfg = readClientConfig(CLAUDE_SETTINGS).cfg; } catch {}
  const env = cfg.env || {};
  const claudeBase = env.ANTHROPIC_BASE_URL || '';
  const curClaude = current.claude && current.claude !== ROUTER_ID ? findProvider(current.claude) : null;
  const claudeRouter = trimSlash(claudeBase) === ROUTER_URL;
  live.claude = { base_url: claudeBase, model: env.ANTHROPIC_MODEL || '', router: claudeRouter,
    // 槽位 env 现值(控制台对比槽位表,提示漂移):别名 = 已托管,其他值 = 用户手设
    slots: Object.fromEntries(CLAUDE_SLOTS.map(n => [n, env[CLAUDE_SLOT_ENV[n]] || ''])),
    match: claudeRouter
      // 路由模式:current 记的是 "@router" 哨兵,或库里有渠道自己就指向代理
      ? (current.claude === ROUTER_ID
        || !!(curClaude && trimSlash(curClaude.base_url) === ROUTER_URL && curClaude.api_key === (env.ANTHROPIC_AUTH_TOKEN || '')))
      : !!(curClaude && curClaude.base_url === claudeBase && curClaude.api_key === (env.ANTHROPIC_AUTH_TOKEN || '')) };

  let text = ''; try { text = fs.readFileSync(CODEX_CONFIG, 'utf8'); } catch {}
  const provider = codexTopLevel(text, 'model_provider');
  const model = codexTopLevel(text, 'model');
  let base = '', wire = '';
  const sec = text.match(new RegExp(`\\[model_providers\\.${provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\][^\\[]*`));
  if (sec) { const b = sec[0].match(/base_url\s*=\s*"([^"]*)"/); base = b ? b[1] : ''; const w = sec[0].match(/wire_api\s*=\s*"([^"]*)"/); wire = w ? w[1] : ''; }
  const curCodex = current.codex && current.codex !== ROUTER_ID ? findProvider(current.codex) : null;
  const codexRouter = provider === ROUTER_SECTION || trimSlash(base) === ROUTER_URL + '/v1' || trimSlash(base) === ROUTER_URL;
  live.codex = { provider, model, base_url: base, wire_api: wire, router: codexRouter,
    match: codexRouter
      ? (current.codex === ROUTER_ID
        || !!(curCodex && trimSlash(curCodex.base_url) === ROUTER_URL + '/v1' && curCodex.api_key && sec && sec[0].includes(tomlStr(curCodex.api_key))))
      : !!(curCodex && provider === 'mixr-' + curCodex.id && curCodex.api_key && sec && sec[0].includes(tomlStr(curCodex.api_key))) };
  live.zcode = liveZcodeState();
  return live;
}

// ---------------------------------------------------------------- 渠道连通性测试
function testProvider(p) {
  if (!p.api_key) return Promise.resolve({ ok: false, error: '未配置 API Key' });
  const u = new URL(p.base_url);
  // 配了出站代理时先探隧道:隧道不通的环境里直连探活报"通"会误导(生产流量并不直连)
  return upstreamProxyCheck(u).then(r => r || testProviderUpstream(p, u));
}

function upstreamProxyCheck(u) {
  if (!upstreamAgent(u.protocol)) return Promise.resolve();
  return new Promise(resolve => {
    const transport = u.protocol === 'https:' ? https : http;
    const creq = transport.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: '/', method: 'GET', agent: upstreamAgent(u.protocol), timeout: TEST_TIMEOUT_MS,
    }, cres => { cres.resume(); resolve(); });
    creq.on('timeout', () => creq.destroy(new Error('timeout')));
    creq.on('error', e => resolve({ ok: false, error: '出站代理不可用: ' + e.message }));
    creq.end();
  });
}

function testProviderUpstream(p, u) {
  if (p.wire_api) { // codex(OpenAI 系):免费探活 GET <base>/models
    return new Promise(resolve => {
      const transport = u.protocol === 'https:' ? https : http;
      const creq = transport.request({
        protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        // 探活路径与真实转发同规则:base_url 裸域名也要落到 /v1/models(拼成 <裸域名>/models 会 404/503)
        path: joinUpstreamPath(u.pathname, '/v1/models'), method: 'GET', timeout: TEST_TIMEOUT_MS,
        agent: upstreamAgent(u.protocol),
        headers: { 'Authorization': 'Bearer ' + p.api_key, 'User-Agent': DEFAULT_UA },
      }, cres => {
        const cs = []; cres.on('data', c => { if (cs.length < 64) cs.push(c); });
        cres.on('end', () => resolve({ ok: cres.statusCode >= 200 && cres.statusCode < 300, status: cres.statusCode,
          body: Buffer.concat(cs).toString('utf8').slice(0, 300) }));
      });
      creq.on('timeout', () => creq.destroy(new Error('timeout')));
      creq.on('error', e => resolve({ ok: false, error: e.message }));
      creq.end();
    });
  }
  // claude(Anthropic 系):最小 messages 请求(路径复用 joinUpstreamPath,base_url 带 /v1 不会拼成 /v1/v1)
  //
  // headers 必须**先建好再交给 applyModel**:它把 [1m] 后缀换成 anthropic-beta 头是写进
  // 传入对象的,早先这里传的是字面量 {},改完即丢——探活发出去的是"裸模型名 + 无 beta 头",
  // 而声明了 1m 的上游(anyrouter 的 claude-fable-5-1)对这种请求一律回 400「请启用 1m 上下文
  // 后重试」。于是渠道明明能跑真实流量,卡片上却永远挂着那次失败。转发链路(见 applyModel 的
  // 另一处调用)不存在这个问题。
  const headers = { 'Content-Type': 'application/json',
    'x-api-key': p.api_key, 'Authorization': 'Bearer ' + p.api_key,
    'User-Agent': DEFAULT_UA, 'anthropic-version': '2023-06-01' };
  const model = applyModel(p.models[0] || 'claude-opus-5', headers);
  const body = JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] });
  headers['Content-Length'] = Buffer.byteLength(body);
  return new Promise(resolve => {
    const transport = u.protocol === 'https:' ? https : http;
    const creq = transport.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: joinUpstreamPath(u.pathname, '/v1/messages'), method: 'POST', timeout: TEST_TIMEOUT_MS,
      agent: upstreamAgent(u.protocol),
      headers,
    }, cres => {
      const cs = []; cres.on('data', c => { if (cs.length < 64) cs.push(c); });
      cres.on('end', () => resolve({ ok: cres.statusCode >= 200 && cres.statusCode < 300, status: cres.statusCode,
        body: Buffer.concat(cs).toString('utf8').slice(0, 300) }));
    });
    creq.on('timeout', () => creq.destroy(new Error('timeout')));
    creq.on('error', e => resolve({ ok: false, error: e.message }));
    creq.end(body);
  }).then(r => ({ ...r, model }));
}

// ---------------------------------------------------------------- 控制台
function maskKey(k) {
  if (!k) return '';
  return k.length > 12 ? k.slice(0, 6) + '…' + k.slice(-4) : '***';
}
// 老式单 Key 渠道(只有 api_key、没有 keys 清单)在控制台里同样要看得见:给它合成一条固定
// id 的「账号1」。否则编辑弹窗的清单是空的,用户"再加一把"时服务端只看到新清单,老 Key 被整份替换掉
const LEGACY_KEY_ID = 'klegacy';
function ringOf(p) {
  if (Array.isArray(p.keys) && p.keys.length) return p.keys;
  return p.api_key ? [{ id: LEGACY_KEY_ID, label: '账号1', key: p.api_key }] : [];
}
function publicProvider(p) {
  const { api_key, keys, ...rest } = p;
  const ring = ringOf(p);
  return { ...rest, key_masked: maskKey(api_key), has_key: !!api_key,
    keys: ring.map(k => ({ id: k.id, label: k.label, key_masked: maskKey(k.key) })),
    active_key: ring.some(k => k.id === p.active_key) ? p.active_key : ((ring[0] || {}).id || '') };
}

// authHeaderValue / hasCtlChar 已在文件头部从 lib/routing/headers.js 引入(同实现同文案)

// 控制台写接口的类型闸门。以前大量字段直接 String(b.x):对象会变成 "[object Object]"
// 存进配置(models 就真被存成 ["[object Object]"])、数组会被当成字符串、数字/对象塞进
// active_key 会静默把生效 Key 重置成第一把。这些都不是"用户想要的结果",而是**看起来保存
// 成功了**的坏配置——比直接 400 难查得多(渠道名对、模型名却成了 [object Object])。
// 只接受"本来就是字符串/数字"的值;其余一律 400 说清哪个字段。
function strField(b, key, label) {
  if (b[key] === undefined) return undefined;
  const v = b[key];
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  throw zcodeConfig.invalid(`${label} 必须是字符串`);
}
// 字符串列表:数组里每个元素都得是字符串/数字。以前只判 Array.isArray,于是
// [null,{},5] 原样存进 models,后续按模型名匹配全部失配却没有任何提示。
function strListField(b, key, label) {
  if (b[key] === undefined) return undefined;
  const v = b[key];
  if (typeof v === 'string') return v.split(',').map(s => s.trim()).filter(Boolean);
  if (!Array.isArray(v)) throw zcodeConfig.invalid(`${label} 必须是字符串或字符串数组`);
  return v.map((x, i) => {
    if (typeof x === 'string') return x.trim();
    if (typeof x === 'number' && Number.isFinite(x)) return String(x);
    throw zcodeConfig.invalid(`${label} 第 ${i + 1} 项不是字符串`);
  }).filter(Boolean);
}

// 同一渠道可存多把 Key(同 provider 多账号),切换 = 换生效 Key;api_key 始终等于生效那把,
// 这样转发、测试、切换客户端这些老路径一行都不用改
function normalizeKeys(input, prev = []) {
  const out = [];
  for (const raw of Array.isArray(input) ? input : []) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim() || ('k' + Math.random().toString(36).slice(2, 8));
    const old = prev.find(x => x.id === id);
    const key = String(raw.key || '').trim() || (old ? old.key : '');
    if (!key) return { error: '每个 Key 都要有值（已有的留空表示不改）' };
    if (hasCtlChar(key)) return { error: 'API Key 不能包含换行或控制字符' };
    if (out.some(k => k.key === key)) continue;            // 同一个 Key 只留一条
    out.push({ id, label: String(raw.label || (old && old.label) || '').trim() || `账号${out.length + 1}`, key });
  }
  return { keys: out };
}

// 控制台 API 的跨站写保护。这个服务只监听 127.0.0.1、不带任何凭证,但"只有本机能连"
// **不等于"只有本机程序能改"**:任意网页都能向 http://127.0.0.1:8788 发跨站请求
// (DNS rebinding 还能绕过同源策略直读响应),而 PUT/POST 的 JSON 写操作是"简单请求",
// 浏览器不预检就直接发出去了 —— 实测一个跨站 PUT 能把用户的渠道静默停用、改名。
// 判据用 Sec-Fetch-Site:浏览器发的跨站请求必带这个头且值为 cross-site;同源控制台
// (含 Swift 壳里的 WKWebView)是 same-origin;curl/mixctl 这类非浏览器客户端不发此头。
// 只拦"跨站来源",不做鉴权:没有 Origin 的请求照常通过(本机 CLI 要用)。
// 同源判定必须拿请求自己的 Host 头比,不能用配置里的 UI_PORT——端口可能是 0(测试)
// 或 MIXUI_PORT 指定的别的值,拿配置常量比会把控制台自己的请求误判成跨站。
function crossSiteWrite(req) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site === 'cross-site') return true;
  // 老浏览器不发 Sec-Fetch-Site:用 Origin 兜。Origin 的 host:port 与请求的 Host 一致
  // 就是同源,否则跨源。非浏览器客户端没有 Origin,不受影响
  const origin = String(req.headers['origin'] || '').trim();
  if (!origin) return false;
  try {
    const o = new URL(origin);
    const host = String(req.headers.host || '').trim().toLowerCase();
    return !host || o.host.toLowerCase() !== host;
  } catch { return true; } // Origin 存在却解析不了:当跨站处理
}

function apiHandler(req, res) {
  const send = (code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(b); };
  const url = new URL(req.url, `http://${HOST}:${UI_PORT}`);
  const p = url.pathname;
  // 写操作先过跨站闸门(读接口不动:跨站读会被浏览器同源策略挡住,且它本就不返回明文密钥)
  if (req.method !== 'GET' && req.method !== 'HEAD' && crossSiteWrite(req)) {
    return send(403, { error: '拒绝跨站写入:控制台只接受同源或本机客户端的请求' });
  }
  const readBody = () => new Promise((ok, bad) => {
    const cs = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > BODY_LIMIT) { req.destroy(); return bad(new Error('too large')); } cs.push(c); });
    req.on('end', () => ok(Buffer.concat(cs).toString('utf8')));
    req.on('error', bad);
  });

  const readObject = async () => {
    const raw = (await readBody()) || '{}';
    // 同代理入口:深度越界会让 JSON.parse 抛 RangeError(不是 catch 得住的语法错)
    if (!jsonDepthOk(raw)) throw zcodeConfig.invalid(`请求体嵌套层数超过 ${MAX_JSON_DEPTH} 层`);
    let body;
    try { body = JSON.parse(raw); }
    catch { throw zcodeConfig.invalid('请求体不是合法 JSON'); }
    if (!zcodeConfig.isObject(body)) throw zcodeConfig.invalid('请求体必须是 JSON 对象');
    return body;
  };

  Promise.resolve().then(async () => {
    // ---- 状态
    if (req.method === 'GET' && p === '/api/state') {
      return send(200, {
        version: VERSION, proxy_port: PROXY_PORT, ui_port: UI_PORT,
        uptime_s: Math.floor(process.uptime()), pid: process.pid, code_revision: CODE_REVISION,
        stats: todayStats(),
        providers: { claude: store.claude.map(publicProvider), codex: store.codex.map(publicProvider) },
        current, live: liveState(), routes, slots: slotsPublic(),
        sessions: sessionList(),
        cooldowns: Object.entries(sess.cooldowns).map(([id, until]) => ({ provider: id, until, name: (findProvider(id) || {}).name || id })),
        session_ttl_min: Math.round(SESSION_TTL_MS / 60000), cooldown_s: Math.round(COOLDOWN_MS / 1000),
        router: { id: ROUTER_ID, url: ROUTER_URL, token: ROUTER_TOKEN,
          claude_base: ROUTER_URL, codex_base: ROUTER_URL + '/v1', zcode_base: ROUTER_URL,
          endpoints: ENDPOINTS.map(e => `${e.app === 'claude' ? 'Anthropic' : 'OpenAI'} ${e.path}`) },
      });
    }
    // ---- 健康状态(只读:熔断器/冷却/超时与重试配置)
    if (req.method === 'GET' && p === '/api/health') {
      return send(200, healthStatus());
    }
    // ---- 日志(支持过滤:app / provider 模型子串 / model 子串 / status=ok|err|具体码 / limit)
    if (req.method === 'GET' && p === '/api/logs') {
      const q = url.searchParams;
      const limit = Math.min(Number(q.get('limit') || 200), RING_SIZE);
      const app = q.get('app') || '';
      const prov = (q.get('provider') || '').toLowerCase();
      const model = (q.get('model') || '').toLowerCase();
      const sess = (q.get('session') || '').toLowerCase();
      const status = q.get('status') || '';
      let items = ring;
      if (app) items = items.filter(e => (e.app || 'claude') === app);
      if (prov) items = items.filter(e => (e.provider || '').toLowerCase().includes(prov));
      if (model) items = items.filter(e => (e.model_in || '').toLowerCase().includes(model) || (e.model_out || '').toLowerCase().includes(model));
      if (sess) items = items.filter(e => (e.session || '').toLowerCase().includes(sess));
      if (status === 'ok') items = items.filter(e => e.status >= 200 && e.status < 400 && !e.err);
      else if (status === 'err') items = items.filter(e => e.status >= 400 || e.status === 0 || e.err);
      else if (status) items = items.filter(e => String(e.status) === status);
      return send(200, { logs: items.slice(-limit).reverse() });
    }
    // ---- 统计:ring 内存窗口内的全量聚合(总数/成功率/token/按组/按渠道/按模型)
    if (req.method === 'GET' && p === '/api/stats') {
      let reqs = 0, ok = 0, inTok = 0, outTok = 0, cache = 0;
      const byProvider = {}, byModel = {}, byApp = {};
      for (const e of ring) {
        reqs++;
        if (e.status >= 200 && e.status < 400 && !e.err) ok++;
        inTok += e.in || 0; outTok += e.out || 0; cache += e.cache_read || 0;
        const ay = e.app || 'claude';
        byApp[ay] = (byApp[ay] || 0) + 1;
        const pv = e.provider || '(未知)';
        byProvider[pv] = (byProvider[pv] || 0) + 1;
        const mk = e.model_out || e.model_in || '(?)';
        byModel[mk] = (byModel[mk] || 0) + 1;
      }
      return send(200, { reqs, ok, ok_rate: reqs ? Math.round(ok * 100 / reqs) : 100, inTok, outTok, cache, by_app: byApp, by_provider: byProvider, by_model: byModel });
    }
    // ---- 渠道 CRUD(app = claude | codex)
    if (req.method === 'POST' && p === '/api/providers') {
      const b = await readObject();
      if (b.app !== undefined && !['claude', 'codex'].includes(b.app)) return send(400, { error: '渠道 app 必须是 claude 或 codex' });
      const app = b.app || 'claude';
      if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return send(400, { error: 'enabled 必须是布尔值' });
      if (b.wire_api !== undefined && !(app === 'claude' ? ['anthropic', 'responses', 'chat'] : ['responses', 'chat']).includes(b.wire_api))
        return send(400, { error: app === 'claude' ? 'claude 渠道的 wire_api 必须是 anthropic、responses 或 chat' : 'wire_api 必须是 responses 或 chat' });
      // name 也走类型闸门:以前 String({}) → "[object Object]" 直接存成渠道名
      if (b.name !== undefined) strField(b, 'name', '渠道名');
      if (!String(b.name || '').trim() || !b.base_url) return send(400, { error: 'name 与 base_url 必填' });
      if (!validBaseUrl(b.base_url)) return send(400, { error: 'base_url 必须是合法的 http(s) URL,如 https://api.example.com' });
      if (app === 'codex' && !b.model) return send(400, { error: 'Codex 渠道必须填模型名' });
      const id = (app === 'codex' ? 'c' : 'p') + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      // 凭据里的换行会让 transport.request 同步抛(见 authHeaderValue):写的时候就不收,
      // 并且不留"只有空白"的 key——PUT 里那是"不改动"的哨兵,存下来就成了一个永远 401 的渠道
      if (hasCtlChar(b.api_key)) return send(400, { error: 'API Key 不能包含换行或控制字符' });
      const prov = { id, name: String(b.name).trim(), base_url: String(b.base_url).replace(/\/+$/, ''),
        api_key: authHeaderValue(b.api_key), enabled: b.enabled !== false,
        note: strField(b, 'note', '备注') ?? '', created_at: new Date().toISOString() };
      if (app === 'claude') {
        prov.models = strListField(b, 'models', '模型列表') || [];
        prov.slots = normalizeChannelSlots(b.slots);
        prov.ua = strField(b, 'ua', 'User-Agent') ?? '';
        // responses/chat:该渠道的模型只挂在 Codex(Responses)/OpenAI(Chat)型通道上,由本进程翻译
        if (b.wire_api === 'responses' || b.wire_api === 'chat') prov.wire_api = b.wire_api;
      } else {
        prov.model = strField(b, 'model', '模型名') ?? '';
        prov.wire_api = b.wire_api === 'chat' ? 'chat' : 'responses';
        // 纯文本网关(GLM 一类):把 responses 里的图片换成一句说明,而不是让上游 400
        prov.drop_images = !!b.drop_images;
      }
      if (Array.isArray(b.keys) && b.keys.length) {
        const kr = normalizeKeys(b.keys, []);
        if (kr.error) return send(400, { error: kr.error });
        prov.keys = kr.keys;
        prov.active_key = prov.keys[0].id;
        prov.api_key = prov.keys[0].key;
      }
      try {
        withStoreRollback(() => store[app].push(prov));
      } catch (e) { return send(500, { error: '写入渠道库失败: ' + e.message }); }
      return send(200, { ok: true, id });
    }
    let m = p.match(/^\/api\/providers\/([^/]+)$/);
    if (m) {
      const prov = findProvider(m[1]);
      if (!prov) return send(404, { error: '渠道不存在' });
      if (req.method === 'PUT') {
        const b = await readObject();
        if (b.app !== undefined && b.app !== providerApp(prov.id)) return send(400, { error: '不能改变渠道所属协议组 app' });
        if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return send(400, { error: 'enabled 必须是布尔值' });
        if (b.wire_api !== undefined && !(providerApp(prov.id) === 'claude' ? ['anthropic', 'responses', 'chat'] : ['responses', 'chat']).includes(b.wire_api))
          return send(400, { error: providerApp(prov.id) === 'claude' ? 'claude 渠道的 wire_api 必须是 anthropic、responses 或 chat' : 'wire_api 必须是 responses 或 chat' });
        // 先在副本上改,全部校验通过再整体替换。以前是直接往 prov 上赋值:base_url 校验失败
        // 之类的 400 只让**这一项**没写进去,前面已经写进去的 enabled/base_url/name 留在内存里,
        // 下一次保存别的渠道时被一起落盘——"保存失败"却真的改了配置(还可能顺手停用渠道)。
        const next = { ...prov };
        if (providerApp(prov.id) === 'claude' && Array.isArray(next.keys)) next.keys = next.keys.map(k => ({ ...k }));
        if (b.name !== undefined) next.name = String(strField(b, 'name', '渠道名')).trim();
        if (b.base_url !== undefined) {
          if (!validBaseUrl(b.base_url)) return send(400, { error: 'base_url 必须是合法的 http(s) URL,如 https://api.example.com' });
          next.base_url = String(b.base_url).replace(/\/+$/, '');
        }
        // 留空 = 不改动。判据必须先 trim 再判:以前写的是 if (b.api_key),于是 "   " 是真值,
        // 会把一把能用的 Key 换成一串空格,渠道此后永远 401,而控制台看着像"设过了"
        if (b.api_key !== undefined) {
          const k = String(b.api_key);
          if (k.trim()) {
            if (hasCtlChar(k)) return send(400, { error: 'API Key 不能包含换行或控制字符' });
            next.api_key = authHeaderValue(k);
          }
        }
        if (b.enabled !== undefined) next.enabled = !!b.enabled;
        if (b.note !== undefined) next.note = strField(b, 'note', '备注');
        if (providerApp(prov.id) === 'claude') {
          const models = strListField(b, 'models', '模型列表');
          if (models !== undefined) next.models = models;
          if (b.slots !== undefined) next.slots = normalizeChannelSlots(b.slots);
          if (b.ua !== undefined) next.ua = strField(b, 'ua', 'User-Agent');
          if (b.wire_api !== undefined) { if (b.wire_api === 'responses' || b.wire_api === 'chat') next.wire_api = b.wire_api; else delete next.wire_api; }
        } else {
          if (b.model !== undefined) next.model = strField(b, 'model', '模型名');
          if (b.wire_api !== undefined) next.wire_api = b.wire_api === 'chat' ? 'chat' : 'responses';
          if (b.drop_images !== undefined) next.drop_images = !!b.drop_images;
        }
        // 多 Key(同渠道多账号):keys 是清单,active_key 是当前生效那把,api_key 跟着它走
        if (b.keys !== undefined) {
          // keys 必须是数组。以前非数组 → normalizeKeys 的 `Array.isArray(input)?input:[]` 返回空表
          // → kr.keys.length===0 → `delete next.keys`,把该渠道**所有账号一次擦光**并回 200:
          // 界面显示"保存成功",实际只剩当前生效那把,其余账号静默消失,没法恢复。
          if (!Array.isArray(b.keys)) return send(400, { error: 'keys 必须是数组(每项形如 {key,label})' });
          // 清单里留空的行按 prev 解析回原值;老式单 Key 渠道的现存 api_key 也算 prev 的一条,
          // 这样「再加一把」不会把老 Key 挤掉(丢 Key 的根因就在这)
          const kr = normalizeKeys(b.keys, ringOf(prov));
          if (kr.error) return send(400, { error: kr.error });
          // 显式传了非空清单却解析出 0 条:那是解析问题,不是"用户想清空",不能当删除办
          if (b.keys.length && !kr.keys.length) return send(400, { error: 'keys 里没有一条有效的 Key' });
          if (kr.keys.length) next.keys = kr.keys; else delete next.keys;
        }
        // active_key 必须是字符串,而且**必须真的在清单里**:以前 String({}) → "[object Object]",
        // 下面 find 找不到就退回 keys[0] —— 用户以为切换了账号,实际生效的被悄悄换成了第一把
        if (b.active_key !== undefined) {
          const ak = strField(b, 'active_key', '生效 Key');
          if (ak && Array.isArray(prov.keys) && !prov.keys.some(k => k.id === ak))
            return send(400, { error: `生效 Key "${ak}" 不在该渠道的 Key 清单里` });
          next.active_key = ak;
        }
        if (Array.isArray(next.keys) && next.keys.length) {
          const act = next.keys.find(k => k.id === next.active_key) || next.keys[0];
          if (b.api_key) act.key = String(b.api_key).trim();   // 编辑弹窗里改的那把就是当前生效那把
          next.active_key = act.id;
          next.api_key = act.key;
        } else delete next.active_key;
        // 校验全过才落到真对象上:字段逐个赋值而不是整体替换,别把并发期间别处刚写上的字段挤掉
        try {
          withStoreRollback(() => {
            for (const k of Object.keys(prov)) if (!(k in next)) delete prov[k];
            Object.assign(prov, next);
          });
        } catch (e) { return send(500, { error: '写入渠道库失败: ' + e.message }); }
        return send(200, { ok: true });
      }
      if (req.method === 'DELETE') {
        const app = providerApp(prov.id);
        const removed = prov;
        store[app] = store[app].filter(x => x.id !== prov.id);
        if (current[app] === prov.id) current[app] = null;
        if (current.zcode === prov.id) current.zcode = null;
        // 引用该渠道的槽位一并摘除,免得别名路由到不存在的渠道
        let slotChanged = false;
        for (const g of ['claude', 'codex']) {
          for (const [name, s] of Object.entries(slotMap[g])) {
            if (s && s.provider === prov.id) { delete slotMap[g][name]; slotChanged = true; }
          }
        }
        if (slotChanged) saveSlots();
        // 引用该渠道的路由也要一并解开。以前只清槽位和 current,规则里留着已删渠道的 id:
        // 控制台照旧显示"已绑定",请求打上去却得到 503「没有匹配的路由,或路由未绑定渠道」——
        // 报错说没绑定、界面说有绑定,用户只能自己一个个去翻规则找僵尸引用。
        // 单选目标直接清空;池里的引用逐个摘掉(池空则该规则等同未绑定)。
        let routeChanged = false;
        for (const rule of [...(routes.rules || []), routes.default]) {
          if (!rule) continue;
          if (rule.provider === prov.id) { rule.provider = ''; routeChanged = true; }
          if (Array.isArray(rule.pool)) {
            const kept = rule.pool.filter(m => (typeof m === 'string' ? m : m && m.provider) !== prov.id);
            if (kept.length !== rule.pool.length) { rule.pool = kept; routeChanged = true; }
          }
        }
        if (routeChanged) saveRoutes();
        try { saveStore(); }
        catch (e) {
          // 没删干净:把渠道放回去,免得"接口报错、渠道却已经从内存里没了"
          store[app].push(removed);
          return send(500, { error: '写入渠道库失败: ' + e.message });
        }
        return send(200, { ok: true });
      }
    }
    // ---- 连通性测试
    m = p.match(/^\/api\/providers\/([^/]+)\/test$/);
    if (req.method === 'POST' && m) {
      const prov = findProvider(m[1]);
      if (!prov) return send(404, { error: '渠道不存在' });
      const started = Date.now();
      const result = await testProvider(prov);
      return send(200, { ...result, ms: Date.now() - started });
    }
    // ---- 切换客户端配置(cc-switch 核心动作)
    m = p.match(/^\/api\/switch\/([^/]+)$/);
    if (req.method === 'POST' && m) {
      const prov = findProvider(m[1]);
      if (!prov) return send(404, { error: '渠道不存在' });
      const b = await readObject();
      const group = providerApp(prov.id);
      if (b.app !== undefined && !['claude', 'codex', 'zcode'].includes(b.app)) return send(400, { error: '未知客户端 app' });
      const app = b.app === undefined ? group : b.app;
      if (app !== 'zcode' && app !== group) return send(400, { error: '客户端与渠道协议组不兼容' });
      if (!prov.api_key) return send(400, { error: '渠道未配置 API Key,无法切换' });
      try {
        if (app === 'zcode') switchZcode(prov);
        else if (app === 'claude') switchClaude(prov); else switchCodex(prov);
      } catch (e) { return send(e.statusCode || 500, { error: app === 'zcode' && !e.statusCode ? '写入 ZCode 配置失败，请检查配置格式、权限及自有 provider 冲突' : '写入配置失败: ' + e.message }); }
      try {
        withStoreRollback(() => { current[app] = prov.id; });
      } catch (e) { return send(500, { error: '写入渠道库失败: ' + e.message }); }
      return send(200, { ok: true, app, live: liveState()[app] });
    }

    // ---- 路由模式:把客户端整体指向本机代理(此后流量按路由规则分发)
    //   body.slots = true(Claude)时同时按槽位表写入/清理槽位 env(子代理各走各的上游)
    m = p.match(/^\/api\/router\/([^/]+)$/);
    if (req.method === 'POST' && m) {
      const app = m[1];
      if (!['claude', 'codex', 'zcode'].includes(app)) return send(400, { error: '未知客户端 app' });
      const b = await readObject();
      if (b.app !== undefined && b.app !== app) return send(400, { error: 'app 与路径不一致' });
      if (b.slots !== undefined && typeof b.slots !== 'boolean') return send(400, { error: 'slots 必须是布尔值' });
      if (app === 'codex' && !store.codex.length) return send(400, { error: '还没有 Codex 组渠道,先添加渠道再切路由模式' });
      if (app === 'claude' && !store.claude.length) return send(400, { error: '还没有 Claude 组渠道,先添加渠道再切路由模式' });
      // Codex 的 model 是 TOML 顶层 model,mixrouter 只换 model_provider。渠道模型名为空时
      // 写出来就是 `model = ""`,Codex 拿这个空模型名去请求必然失败,而接口回的是 200
      // (渠道创建时的 model 必填校验管不到 PUT 改空,也管不到这里)。
      if (app === 'codex' && store.codex.every(p => !String(p.model || '').trim()))
        return send(400, { error: 'Codex 组渠道都没有填模型名,先补上模型名再切路由模式(否则会写出空 model)' });
      try { switchRouter(app, b); } catch (e) { return send(e.statusCode || 500, { error: app === 'zcode' && !e.statusCode ? '写入 ZCode 配置失败，请检查配置格式、权限及自有 provider 冲突' : '写入配置失败: ' + e.message }); }
      try {
        withStoreRollback(() => { current[app] = ROUTER_ID; });
      } catch (e) { return send(500, { error: '写入渠道库失败: ' + e.message }); }
      return send(200, { ok: true, app, live: liveState()[app], ...(app === 'claude' && b.slots ? { slots: slotsPublic().claude } : {}) });
    }

    // ---- 会话:列表 / 手动改绑(把某个对话钉到指定渠道)/ 解绑
    if (req.method === 'GET' && p === '/api/sessions') {
      return send(200, { sessions: sessionList() });
    }
    if (req.method === 'DELETE' && p === '/api/sessions') {
      sess.sessions.clear(); saveSessionsSoon();
      return send(200, { ok: true, cleared: true });
    }
    let ms = p.match(/^\/api\/sessions\/([^/]+)\/pin$/);
    if (req.method === 'POST' && ms) {
      const key = decodeURIComponent(ms[1]);
      const s = sess.sessions.get(key);
      if (!s) return send(404, { error: '会话不存在(可能已过期)' });
      const b = await readObject();
      const id = String(b.provider || '');
      if (id) {
        const group = storeOf(s.app || 'claude');
        const prov = group.find(x => x.id === id);
        if (!prov) return send(404, { error: `渠道不存在(该对话属于 ${s.app === 'codex' ? 'Codex' : 'Claude'} 组,只能绑本组渠道)` });
        if (prov.enabled === false) return send(400, { error: `渠道 "${prov.name}" 已停用,不能绑定` });
        s.providerId = id;
        s.pinned = true;
        if (b.model !== undefined) s.model = String(b.model || '');
        delete sess.cooldowns[id]; // 手动指定即视为"这个渠道我要用",清掉冷却
      } else {
        s.pinned = false; // 置空 = 解除钉定,下次请求重新按策略分配
        s.providerId = '';
      }
      saveSessionsSoon();
      return send(200, { ok: true, session: sessionList().find(x => x.key === key) || null });
    }
    ms = p.match(/^\/api\/sessions\/([^/]+)$/);
    if (req.method === 'DELETE' && ms) {
      const key = decodeURIComponent(ms[1]);
      if (!sess.sessions.has(key)) return send(404, { error: '会话不存在(可能已过期)' });
      sess.sessions.delete(key); saveSessionsSoon();
      return send(200, { ok: true });
    }

    // ---- 路由
    if (req.method === 'PUT' && p === '/api/routes') {
      const b = await readObject();
      if (!Array.isArray(b.rules)) return send(400, { error: 'rules 必须是数组' });
      if ([...b.rules, b.default || {}].some(r => r && r.app !== undefined && !['', 'claude', 'codex'].includes(r.app)))
        return send(400, { error: '路由 app 必须是 claude、codex 或留空，ZCode 复用协议组' });
      // 目标渠道必须真实存在。以前只查 app 字段,渠道 id 写成什么都照收:
      // 存进去之后请求命中这条规则就直接 503,报错还说"没有匹配的路由,或路由未绑定渠道"——
      // 控制台里明明显示已绑定,用户只能一条条翻规则找那个僵尸引用。
      const next = { rules: b.rules.map(normalizeRule), default: normalizeRule(b.default || {}) };
      // 按对象身份区分兜底路由,不靠 id——用户完全可能给规则起一个和兜底重名的 id
      for (const [r, label] of [
        ...next.rules.map(r => [r, `规则 ${r.id}`]),
        [next.default, '兜底路由'],
      ]) {
        const g = ghostRefs(r);
        if (g.length)
          return send(400, { error: `${label} 的${g.map(x => x.where).join('、')}指向不存在的渠道 ${g.map(x => x.id).join('、')}；请重新选择目标渠道，或先删掉该规则` });
        // 声明了 app 却绑了另一组的渠道:poolMembers 只在本组里找,找不到就当没目标,
        // 规则会静默失效成"未绑定渠道"。没声明 app 的规则允许只服务另一组(另一组会跳过它),
        // 所以只拦"规则自己声明的那一组里,一个能用的目标都没有"这一种。
        if (r.app && r.provider) {
          const owner = providerApp(r.provider);
          if (owner && owner !== r.app)
            return send(400, { error: `${label} 声明属于 ${r.app === 'claude' ? 'Claude' : 'Codex'} 组，目标渠道却属于 ${owner === 'claude' ? 'Claude' : 'Codex'} 组；两者必须一致` });
        }
      }
      routes = next;
      saveRoutes();
      sess.resetPools(); // 规则变了,轮转游标作废
      return send(200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/claude/split') {
      return send(200, configureClaudeSplit(await readObject()));
    }

    // ---- 子代理槽位:查 / 改(值 null = 删除该槽;按组部分更新)
    if (req.method === 'GET' && p === '/api/slots') {
      return send(200, { slots: slotsPublic() });
    }
    if (req.method === 'PUT' && p === '/api/slots') {
      const b = await readObject();
      const err = validateSlotPut(b);
      if (err) return send(400, { error: err });
      for (const app of ['claude', 'codex']) {
        const patch = b[app];
        if (!zcodeConfig.isObject(patch)) continue;
        for (const [name, val] of Object.entries(patch)) {
          if (val === null) { delete slotMap[app][name]; continue; }
          if (app === 'claude') {
            // dropTools 是**部分更新**:这一轮没带就保留已有值。写成无条件赋值会把用户
            // 在控制台改 provider/model 时的剥离规则一起抹掉——剥离静默失效,主链又拿到 Bash。
            const prev = slotMap[app][name] || {};
            const next = { provider: val.provider, model: String(val.model || '').trim() };
            const drop = val.dropTools === undefined ? prev.dropTools
              : (val.dropTools || []).map(x => String(x).trim()).filter(Boolean);
            if (drop && drop.length) next.dropTools = drop;
            slotMap[app][name] = next;
          } else {
            slotMap[app][name] = { provider: val.provider };
          }
        }
      }
      saveSlots();
      return send(200, { ok: true, slots: slotsPublic() });
    }

    // ---- 静态文件
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      try {
        const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
      } catch { res.writeHead(500); return res.end('public/index.html 缺失'); }
    }
    if (req.method === 'GET' && p === '/healthz') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}'); }
    send(404, { error: 'not found' });
  }).catch(e => { try { send(e.statusCode || 500, { error: e.message }); } catch {} });
}

// ---------------------------------------------------------------- 启动
function listen(port, handler, label) {
  return new Promise((ok, bad) => {
    const srv = http.createServer(handler);
    srv.on('error', bad);
    srv.listen(port, HOST, () => ok(srv));
  });
}
// 被测试 require 时不自动起服务、不吞异常;只有直接运行才进入常驻模式
if (require.main === module) {
  process.title = 'mixrouter';
  Promise.all([listen(PROXY_PORT, proxyHandler, 'proxy'), listen(UI_PORT, apiHandler, 'ui')]).then(async () => {
    console.log(`[mixrouter v${VERSION}] 代理 :${PROXY_PORT}(Claude /v1/messages · Codex /v1/responses)  控制台 http://${HOST}:${UI_PORT}  渠道 claude ${store.claude.length} / codex ${store.codex.length}`);
    reportGhostRoutes();
    for (const port of altPorts(PROXY_PORT, UI_PORT)) {
      try {
        await listen(port, proxyHandler, `proxy-alt`);
        console.log(`  兼容监听 :${port}(旧客户端指向的端口,同一份状态)`);
      } catch (e) {
        console.error(`  兼容监听 :${port} 未拿到(${e.code || e.message})——该端口上还有别的服务在跑,不影响主端口`);
      }
    }
  }).catch(e => {
    console.error(`启动失败: ${e.message}(端口 ${PROXY_PORT}/${UI_PORT} 是否被占用?)`);
    process.exit(1);
  });
  // 长驻进程兜底:单次请求内的意外异常只记日志,不退出
  process.on('uncaughtException', e => console.error(`[uncaught] ${new Date().toISOString()} ${e.stack || e}`));
  process.on('unhandledRejection', e => console.error(`[unhandled] ${new Date().toISOString()} ${e && (e.stack || e.message) || e}`));
  // 优雅退出:落盘运行时状态 + 以 0 退出。launchd 的 KeepAlive.SuccessfulExit=false 靠这个区分
  // 「mixctl stop / launchctl kickstart -k 的正常停止」与「真崩了」,前者不会被立刻重新拉起。
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
    try { saveStore(); saveRoutes(); saveSlots(); flushSessions(); } catch {}
    process.exit(0);
  });
}

// 供测试与脚本复用;store/routes/current 经 _state 存取以保持闭包绑定
module.exports = {
  VERSION, proxyHandler, apiHandler, listen,
  resolveRoute, applyModel, safeHeader, extractUsage, maskKey, tomlStr, validBaseUrl,
  switchClaude, switchCodex, switchClaudeRouter, switchCodexRouter, switchRouter,
  switchZcode, switchZcodeRouter, zcodeSpec, zcodeRouterSpec, liveZcodeState, joinUpstreamPath,
  liveState, testProvider, codexTopLevel, writeCodexConfig,
  // v3 会话分发
  sessionIdentity, sessionLabel, parseSessionId, matchWhen, normalizeRule, poolMembers, ruleBelongsToApp, bodyRouteText,
  ghostRefs, reportGhostRoutes,
  sessionList, buildUpstreamHeaders, clientToken, strategyOf, applyLabel,
  // v3.1 OpenAI 端点(Codex 组)
  ENDPOINTS, classifyProxyRequest, wireOf, upstreamPathOf, modelList, buildOpenAiHeaders,
  codexHeaderSessionId, codexBodySessionId, codexFirstUserText, codexUserTexts, extractUsageOpenAI, extractUsageFor,
  responsesToChat, chatJsonToResponses, streamChatAsResponses, chatToolChoice, itemToChatMessages,
  // claude 组 chat 上游翻译(lib/wire-chat.js)
  wireChat,
  // v3.2 子代理槽位
  slotAlias, resolveSlot, slotsPublic, validateSlotPut, CLAUDE_SLOTS, CLAUDE_SLOT_ENV,
  normalizeChannelSlots, CLAUDE_SLOT_KEYS, claudeSplitPatch, configureClaudeSplit, altPorts,
  // v3.2 渠道池主备策略
  pickMember, markCooldown, inCooldown,
  // v3.4 上游健康(熔断/冷却/超时)
  health, healthStatus, errorClass, providerEligible,
  ROUTER_ID, ROUTER_URL, ROUTER_TOKEN, ROUTER_SECTION,
  _state: {
    get store() { return store; }, set store(v) { store = v; },
    get routes() { return routes; }, set routes(v) { routes = v; },
    get current() { return current; }, set current(v) { current = v; },
    get sessions() { return sess.sessions; }, set sessions(v) { sess.sessions = v; },
    get cooldowns() { return sess.cooldowns; }, set cooldowns(v) { sess.cooldowns = v; },
    get slotMap() { return slotMap; }, set slotMap(v) { slotMap = v; },
    // 池轮转游标表(ruleId -> 游标)。**必须是 getter**:resetPools() 会整份换掉这个对象,
    // 快照下来的引用会在重置后指向旧表。路由预览的「看一眼不改游标」断言要拿它做前后对照。
    get pools() { return sess.pools; },
    // 生效中的请求体上限与超限后的排空预算(只读)。测试用它证明非法的 MIXR_BODY_LIMIT_MB
    // 会回落默认值,而不是变成 NaN 把上限静默取消(`size > NaN` 恒 false = 多大的体都照收)。
    get bodyLimit() { return BODY_LIMIT; },
    get bodyDrainExtra() { return BODY_DRAIN_EXTRA; },
    get bodyDrainMs() { return BODY_DRAIN_MS; },
    get bodyDrainAborts() { return bodyDrainAborts; },
    get bodyDrainTimeouts() { return bodyDrainTimeouts; },
    resetPools() { sess.resetPools(); },
    resetHealth() { health.clear(); },
    bindSession(key, providerId, extra = {}) {
      sess.sessions.set(key, { providerId, model: '', ruleId: '', label: '', kind: 'header',
        created: Date.now(), lastUsed: Date.now(), reqs: 0, inTok: 0, outTok: 0, pinned: false, ...extra });
      return sess.sessions.get(key);
    },
  },
};
