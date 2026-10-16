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
// saveJson 原来定义在本文件里;机制已合并进 lib/atomic-write.js
// (同一个仓库不留两份逐字相同的实现),这里只把名字接过来,
// 下面的调用点与注入 createSessionStore 的 deps 一字不用改。
const { writeFileAtomic, writeJsonAtomic: saveJson } = require('./lib/atomic-write');
// 运行期日志清理(responses 归档目录 + launchd.log)。requests.jsonl 由
// request-log/log-files 那套按天轮转管,不归这里 —— 见该模块头注释。
const { sweepLogs, DEFAULT_RETAIN_DAYS } = require('./lib/log-retention');
// claude 客户端 + chat/responses 上游两条翻译线共用的收尾(原来各写一遍,见该模块头注释)
const { createAnthropicTranslator } = require('./lib/wire-anthropic-translator');
const wireResponses = require('./lib/wire-responses');
const wireChat = require('./lib/wire-chat');
const { upstreamAgent, transportAgent, destroyAgents } = require('./lib/upstream-proxy');
const imageRelay = require('./lib/image-relay');
const toolFilter = require('./lib/tool-filter');
const { codeRevision } = require('./lib/runtime-code');
// ---- 路由与会话模块(require 不启动服务)----
const endpoints = require('./lib/routing/endpoints');
const headersLib = require('./lib/routing/headers');
const rulesLib = require('./lib/routing/rules');
const strategyLib = require('./lib/routing/strategy');
const poolLib = require('./lib/routing/pool');
const compactLib = require('./lib/routing/compact');
const { ringOf } = require('./lib/routing/keys');
const sessionConfig = require('./lib/routing/session-config');
const { createCompactWindow } = require('./lib/compact-window');
const { createResolver } = require('./lib/routing/resolve');
const { createExplainer } = require('./lib/routing/explain');
const { createSessionStore } = require('./lib/routing/sessions');
const slotsLib = require('./lib/routing/slots');
const { createRequestLog, cursorHttpStatus } = require('./lib/observability/request-log');
// 备份清点(只读)。这里只取 listBackups —— 差异预览(compareWithLive)是 mixctl backups --diff
// 的事,不往常驻进程里接:控制台要的是"盘上有哪些备份、下一份顶掉谁",不是逐个解析配置正文。
const { listBackups } = require('./lib/backup/inventory');
// 备份池目标表**唯一**一份(见该模块文件头:/api/backups 与 mixctl 都从它取,谁都不许自己再列)。
// LIVE_FILES 同时是本文件下面三个常量(DATA_DIR / CLAUDE_SETTINGS / CODEX_CONFIG)的真值来源 ——
// 同一条路径规则存两份,失败模式不是当场出错,是**很久以后在别处出错**(实测过:默认值写错时
// 全部用例仍绿,因为测试全程设着环境变量,默认值分支根本走不到)。见该模块 LIVE_FILES 那节。
const { backupTargets, LIVE_FILES } = require('./lib/backup/targets');
const wireOpenai = require('./lib/wire-openai-bridge');
const identity = require('./lib/session/identity');
const { createResponseArchive } = require('./lib/observability/response-archive');
// ---- 请求体 / HTTP 响应体 / 上游响应攒包 ----
// 这三组原来都在本文件里:深度守卫与两套读体各写一份、错误体三十来处手写 writeHead、
// 攒包模式在代理响应分支里抄了八遍。判据与形状搬进模块,本文件只留调用点。
const httpBody = require('./lib/http/body');
const httpRespond = require('./lib/http/respond');
const protoErrorLib = require('./lib/http/proto-error');
const collect = require('./lib/upstream/collect');
// 上游错误体 → 人话原因(三条线共用;但**怎么写日志、回什么形状**各线有意不同)
const { upstreamErrorText } = require('./lib/upstream-error-text');
// 上游原因落进日志的写法(6 处 slice(0,400)。空体 → '(空响应体)')
const { clip, errBodyText, errLine, errLineOrPlaceholder } = require('./lib/observability/err-text');
// [1M] 后缀 → 剥后缀 + 追加 anthropic-beta(见模块头:headers 必须真传进来)
const { applyModel } = require('./lib/model-suffix');
// TOML 基本字符串与 config.toml 顶层键读取。读与写必须是同一套认法,所以这两个名字
// 由 lib/codex-config.js 统一提供(见下面 codexTopLevel 的定义处)。
// 客户端配置文件的写前备份(名字模板与保留池规则是契约,见模块头)
const { backupFile } = require('./lib/config-backup');
// 渠道连通性测试:先探隧道再探上游(拆成三个模块,这里只接总入口)
const { testProvider } = require('./lib/provider-test');
const codexToml = require('./lib/codex-toml');
// Codex 配置的读写引擎(本地一侧):解析/校验/外科手术式改写 + 能力目录同步。
// 与 lib/toml.js + lib/codex-toml.js 是**同一件事的两套实现**,合并时保留两套代价太大,
// 见下面 writeCodexConfig / liveState 的说明:本文件统一走这一套。
const codexConfig = require('./lib/codex-config');

const VERSION = '3.6.0';
const ROOT = __dirname;
const CODE_REVISION = codeRevision(ROOT);
// 运行时数据(providers/routes/logs)目录可整体重定向(MIXR_DATA_DIR),测试用,避免碰真实配置
const DATA_DIR = LIVE_FILES.dataDir(process.env, ROOT);
const PROXY_PORT = Number(process.env.MIXROUTER_PORT || 8787);
const UI_PORT = Number(process.env.MIXUI_PORT || 8788);
const HOST = '127.0.0.1';
const PROVIDERS_FILE = path.join(DATA_DIR, 'providers.json');
const ROUTES_FILE = path.join(DATA_DIR, 'routes.json');
const LOG_FILE = path.join(DATA_DIR, 'logs', 'requests.jsonl');
// 返回正文可能含用户数据，只有显式开启才保存，不进入元数据日志或控制台 API。
const RESPONSE_ARCHIVE_ON = process.env.MIXR_RESPONSE_ARCHIVE === 'on';
const RESPONSE_ARCHIVE_DIR = process.env.MIXR_RESPONSE_ARCHIVE_DIR || path.join(DATA_DIR, 'logs', 'responses');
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
// JSON 嵌套深度上限与守卫、以及两套读体(代理入口 / 控制台写接口)的实现都在 lib/http/body.js,
// 连"超限时报哪句话"也在那边。这里不留裸名,调用点一律 httpBody.*。
// (IMAGE_RELAY_ON 仍是本文件的开关:它决定是否启用识图中继,与模块无关。)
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
// 探活的时限、兜底 UA、响应体保留长度都不在这里了:它们随探测实现搬到
// lib/upstream-probe.js(那份 UA 是"探活时怎么自称",与下面两个转发的 UA 常量的用途不同)。
// agentrouter 等网关校验 UA 形态,裸 curl 一律 401;客户端没带 UA 时用它兜底
const DEFAULT_UA = 'claude-cli/2.1.219 (external, cli)';
// OpenAI 协议端点的兜底 UA(codex 自己带 codex_exec/… 或 codex_cli_rs/…,这个只兜非 codex 客户端)
const DEFAULT_UA_CODEX = 'codex_cli_rs/0.154.0 (external, cli)';
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const RING_SIZE = 500;
// ---- 运行期日志清理 ----
// responses 归档目录与 launchd.log 超过这么多天就清掉(requests.jsonl 走轮转,不在这里)。
// 启动即清一次(处理停机期间攒下的旧日志),之后每 RETENTION_SWEEP_EVERY_MS 清一次。
const LOG_RETAIN_DAYS = envInt('MIXR_LOG_RETAIN_DAYS', DEFAULT_RETAIN_DAYS, 0, 3650);
const RETENTION_SWEEP_EVERY_MS = Math.max(60 * 1000, envInt('MIXR_LOG_SWEEP_MS', 6 * 3600 * 1000, 0));
// 备份保留上限。**唯一定义在 lib/config-backup.js**,这里只把名字接过来:
// mixctl backups 与 /api/backups 报的 keep 必须与真实备份逻辑同值(见那里的 DEFAULT_KEEP)。
const BACKUP_KEEP = require('./lib/config-backup').DEFAULT_KEEP;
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
const CLAUDE_SETTINGS = LIVE_FILES.claudeSettings(process.env, os.homedir());
const compactWindow = createCompactWindow({ globalFile: CLAUDE_SETTINGS });
const CODEX_CONFIG = LIVE_FILES.codexConfig(process.env, os.homedir());

// ---------------------------------------------------------------- 配置存取
function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
// saveJson 已迁到 lib/atomic-write.js(见顶部 require 处的说明)。
// 渠道库:按应用分组。兼容 v2.0 的裸数组格式
function loadStore() {
  const raw = loadJson(PROVIDERS_FILE, null);
  if (Array.isArray(raw)) return { claude: raw, codex: [] };
  return { claude: (raw && raw.claude) || [], codex: (raw && raw.codex) || [] };
}
let store = loadStore();
let current = { claude: null, codex: null, zcode: null };
{ const raw = loadJson(PROVIDERS_FILE, null); if (raw && raw.current) current = { ...current, ...raw.current }; }

// 落盘渠道库。**这是全仓唯一会覆盖 providers.json 的地方**,所以备份也收到这里一处,而不是
// 散到四个调用点各写一遍(withStoreRollback、拆分配置、删渠道时的清引用、退出前的收尾落盘)。
//
// 为什么这个文件非备份不可:它是唯一装**全部渠道明文 api_key** 的文件,而它此前是全仓
// 唯一"会被改写、却没有任何备份"的活文件 —— 客户端配置(settings.json / config.toml /
// zcode config)每次改写前都留一份,连 lib/backup/targets.js 都早把 providers.json 列成一个
// 备份池(`[data]`),可那个池子从建成起就恒为 0 份:清点报的是"这里查过、没有",看着像
// "目前还没有备份",实际是**永远不会有**。一次写坏的渠道库 = 全部渠道与 key 一起没了。
//
// 两个附带结果,都是这条路径本来就该有的:
//   1) backupFile 会把保留池收敛到 keep 份。存满了之后每次保存渠道都轮换,所以预警必须能
//      走出去 —— onWarn 收到 console.warn,同时挂到 storeWarnings 上,由这次保存所属的
//      HTTP 路径取走并带进响应体(与 backupWithWatch 同一条通道,见其说明)。
//   2) 落盘前先清掉本目标自己的临时残留(lib/atomic-write 的 purgeTmpSiblings 一并在
//      backup 选项里做)。那些残留的名字会占备份池名额,且内容是上一次没写完的半截 JSON。
const saveStore = () => {
  // 先清空:这是全仓唯一的落盘点,把"清掉上一次的预警"放在这里,就不必指望四个调用点
  // 各自记得在写之前清一次。写失败的那两条路径(withStoreRollback 抛错 → sendErr、
  // 删渠道时 saveStore 抛错 → 把渠道放回去再 sendErr)都是**不 drain 就返回**的 ——
  // 留着的话,上一次那句"顶掉了谁"会漏进下一次成功写入的提示里,而那次操作根本没轮换过。
  // 挂在落盘点上的清空让这种漏法结构性不可能,而不是靠每个调用点自觉。
  storeWarnings = [];
  saveJson(PROVIDERS_FILE, { version: 2, current, claude: store.claude, codex: store.codex }, {
    backup: true,
    onWarn: msg => { console.warn(`[mixrouter] ${msg}`); storeWarnings.push(msg); },
  });
};
// 渠道库备份的轮换预警,暂存在这里等这次保存所属的 HTTP 路径来取。
//
// 为什么不用返回值传:唯一的落盘点 saveStore 被四种形状的调用方围着 —— withStoreRollback
// 的契约是"失败即回滚并抛出"(返回值会被四个接口的 `catch (e)` 吞掉)、configureClaudeSplit
// 有它自己的返回体、退出前的收尾落盘更是连 HTTP 都没有。挂一个模块级的暂存,取走即清,
// 四个调用点各加一行 `drainStoreWarnings()`,不必为此改任何一处的返回契约。
//
// 只挂**最近一次** saveStore 的结果,不累积:预警说的是"这一次写入顶掉了谁",而面板要显示的
// 也正是用户刚点的那一下。攒着会把上一次操作的话带到下一次的提示里,那是编造。
// 于是两个方向各清一次:saveStore 落盘前清(见上,挡住"写失败却没 drain 就返回"的两条路径),
// 取走时清(见下)。两处都必要,少一处就会漏。
let storeWarnings = [];
// 取走并清空。必须在**每次**写渠道库的响应构造前调一次(无论这次有没有轮换),
// 否则上一次的预警会漏到下一次请求上。返回 undefined 表示这次什么也没发生。
function drainStoreWarnings() {
  if (storeWarnings.length === 0) return undefined;
  const out = storeWarnings;
  storeWarnings = [];
  return out;
}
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
// 切换客户端配置的**唯一编排**(/api/switch 与 /api/router 两扇门共用)。
// 这两扇门此前都犯了同一个错:先改客户端、后 saveStore —— 而渠道库落盘失败时接口回 500,
// 用户的 ~/.claude/settings.json / ~/.codex/config.toml 已经改完了(`withStoreRollback`
// 回滚的是**内存**里的 current,回不到客户端那一边)。实测:HTTP 500
// `{"error":"写入渠道库失败: simulated"}`,而 settings.json 里 BASE_URL/AUTH_TOKEN
// 与全部混进来的槽位别名都在。
//
// 顺序必须是"渠道库落盘 → 客户端写入":前者失败时什么副作用都还没发生,直接返回即可;
// 后者失败时把渠道库退回去。客户端那一步**失败即原子未生效**(writeFileAtomic 要么整份换新、
// 要么原样不动),所以不需要"写回旧内容"。
//
//   write  —— 真正改客户端配置的那一步,返回 { warnings }(备份池轮换预警)
//   value —— 渠道库 current 要记的值(渠道 id 或 ROUTER_ID)
function applyClientSwitch(app, write, value) {
  const before = { ...current };
  current[app] = value;
  try { saveStore(); }
  catch (e) {
    current = before;
    throw Object.assign(new Error('写入渠道库失败: ' + e.message), { statusCode: 500 });
  }
  // 这一步也会写渠道库,**也会轮换备份池**(池满时最老那份当场被清掉)。预警此前在这两扇门上
  // 整个丢了:响应体里没有 warnings,用户点完"切换"只看到成功。控制台那两扇门本来就在用
  // toastWithBackupWarnings,是服务端没把话说出来。取走即清,与其余出口同一套。
  // (失败那条路上 saveStore 已抛,暂存是空的;回滚那次 saveStore 的预警则留在暂存里,
  //  由下一次落盘的清空兜掉,不会漏进错误响应。)
  const storeWarnings = drainStoreWarnings();
  try {
    const client = write() || {};
    // 两份预警合成一个 warnings 字段:调用方(两扇切换门的 HTTP 出口)本来就在读这个字段,
    // 分成两个字段就要把每个调用点都改一遍,而"哪一份是谁的"对用户没有意义。
    return { ...client, warnings: [...(storeWarnings || []), ...(client.warnings || [])] };
  }
  catch (e) {
    // 客户端没改成就把 current 退回去,免得"控制台说在走路由、客户端却还直连"。
    current = before;
    try { saveStore(); }
    catch (rb) {
      throw Object.assign(new Error(`写入客户端配置失败: ${e.message};回退渠道库也失败: ${rb.message} —— 盘上已不一致,请检查 providers.json`), { statusCode: 500 });
    }
    // **原样透传 4xx**(校验类的拒绝:settings.json 解析不了、ZCode 的 wire_api 不认识……)。
    // 那不是"写客户端配置失败",是"你给的参数不对",回 500 会把用户引到错误的方向;
    // 而且这条路上的 4xx 一定是**在改客户端之前**抛的,所以连"可能已经写了一半"都不成立。
    const code = e.statusCode || 500;
    throw Object.assign(new Error(code < 500 ? e.message : '写入客户端配置失败: ' + e.message), { statusCode: code });
  }
}

// 切换失败时给用户的那句话。zcode 那条是自己的配置格式问题(与渠道库无关),措辞单列。
function clientSwitchMessage(app, e) {
  if (app === 'zcode' && !e.statusCode) return '写入 ZCode 配置失败，请检查配置格式、权限及自有 provider 冲突';
  // 两步各自点名了就不用再套一层;其余仍保持原来的"写入配置失败: <原文>",
  // 免得为这次改动顺手动了一批用户看得见的文案。
  if (/^写入(渠道库|客户端配置)失败/.test(e.message)) return e.message;
  return '写入配置失败: ' + e.message;
}

const storeOf = app => (app === 'codex' ? store.codex : store.claude);
const findProvider = id => store.claude.find(p => p.id === id) || store.codex.find(p => p.id === id) || null;
const providerApp = id => store.claude.some(p => p.id === id) ? 'claude' : (store.codex.some(p => p.id === id) ? 'codex' : null);

// 日志脱敏用的密钥清单:**每次调用现取**,不缓存、不导出。
// 必须是"现取"而不是构造时快照 —— store 里的渠道是运行时可变的:控制台新加的渠道、
// 新加的 key、以及 PUT /api/providers 换上的新 key,都不会进任何启动期快照。
// 而"新填的 key"恰恰是最容易填错、最容易撞上游 401、也最容易被 401 原文回显进 err 的那一把。
// 取 p.api_key 与 p.keys[].key 两处(老式单 key 渠道只有前者,多账号渠道两者都有),
// 顺带把 router token 带上:它同样会被上游当成 Authorization 回显。
function channelSecrets() {
  const out = [];
  for (const list of [store.claude, store.codex]) {
    for (const p of list || []) {
      if (!p) continue;
      if (typeof p.api_key === 'string' && p.api_key) out.push(p.api_key);
      if (Array.isArray(p.keys)) {
        for (const k of p.keys) if (k && typeof k.key === 'string' && k.key) out.push(k.key);
      }
    }
  }
  if (ROUTER_TOKEN) out.push(ROUTER_TOKEN);
  return out;
}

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
else routes = { rules: routes.rules.map(r => rulesLib.normalizeRule(r, { preserveInvalidPin: true })),
  default: rulesLib.normalizeRule(routes.default || {}, { preserveInvalidPin: true }) };
// 可选参数是给 PUT /api/routes 用的:那条路径要**先落盘、成功了再把新值提交到内存**,
// 否则落盘失败时接口回 500、内存里却已经是新规则 —— 而转发读的正是内存。
const saveRoutes = (value = routes) => saveJson(ROUTES_FILE, value);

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
//
// 槽位的**形状逻辑**(常量表、别名、归一化、解析、写入校验、公开视图)整体搬到了
// lib/routing/slots.js;本文件只保留三件事,它们都不是"槽位形状"而是**编排与事务边界**:
//   1) 持有槽位表单例 slotMap(可变的,跨全文件共享)
//   2) 读盘 loadSlots / 落盘 saveSlots —— 模块不碰 I/O
//   3) configureClaudeSplit 的失败即回滚(previous / catch 回滚 / switchClaudeRouter)
// 模块无状态:上面这些调用点把 slotMap 逐个显式传进去,模块既不读它也不改它。
// 常量与别名用解构再导出的写法接过来,调用点与 module.exports 一字不用改。
const {
  CLAUDE_SLOTS, CLAUDE_SLOT_ENV, CLAUDE_SLOT_KEYS, slotAlias, normalizeChannelSlots,
} = slotsLib;

function loadSlots() {
  const raw = loadJson(SLOTS_FILE, null);
  // 形状归一化在 lib/routing/slots.js(纯转换,不碰磁盘);这里只管读盘
  return slotsLib.normalizeSlotsFile(raw);
}
let slotMap = loadSlots();
const saveSlots = () => saveJson(SLOTS_FILE, { version: 1, claude: slotMap.claude, codex: slotMap.codex });

const slotTable = slotsLib.createSlotTable({ storeOf, findProvider, providerApp });
const validateSlotPut = body => slotTable.validateSlotPut(body);
const resolveSlot = (app, modelIn) => slotTable.resolveSlot(slotMap, app, modelIn);
const slotsPublic = () => slotTable.slotsPublic(slotMap);
const claudeSplitPatch = body => slotTable.claudeSplitPatch(slotMap, body);

// switchClaudeRouter 的返回值(客户端配置的备份池轮换预警)在 configureClaudeSplit 里的暂存。
// switchClaudeRouter 另有一个调用点直接把它转出去(switchRouter),那条路接得住返回值,
// 不需要这里;只有 configureClaudeSplit 有自己的返回体,才要暂存一下再并进去。
let clientWarnings = null;

function configureClaudeSplit(body) {
  const patch = claudeSplitPatch(body);
  const previous = slotMap;
  slotMap = { ...slotMap, claude: { ...slotMap.claude, ...patch } };
  try { saveSlots(); } catch (e) { slotMap = previous; throw e; }
  // 路由先持久化,再改客户端;启动只读 slots.json,不自动回放客户端备份。
  //
  // ⚠ 这两步的**顺序是这段代码的语义**,不是风格问题 —— 而它此前与这句注释正好相反:
  // 代码是"先改客户端、再 saveStore()"。于是渠道库落盘失败时,接口回 500,而用户的
  // `~/.claude/settings.json` **已经被改成路由模式**(BASE_URL/AUTH_TOKEN 与全部 mixr-*
  // 槽位别名都写进去了),内存里 current 也已经是 @router,只有 providers.json 上什么都没变。
  // 实测(探针,让原子替换抛 EIO):HTTP 500,客户端配置已改写,槽位已落盘,内存 current=@router
  // 而盘上仍是 null。用户看到的是"应用槽位失败",实际他的 Claude Code 已经被指到本机代理上,
  // 而渠道库不知道这件事 —— 下一次重启,current 从盘上读回来是 null,客户端却还指着路由器。
  //
  // 现在按注释的顺序来:先落盘(current + providers.json),成功了才动客户端。
  // 两步都可能失败,所以两步各自带回滚 —— 回滚本身若也失败,如实说出去,不回一句
  // "应用失败"让人以为什么都没变。
  if (body.apply) {
    try {
      // 与另外两扇切换门走**同一条编排**(见 applyClientSwitch):先落盘 current、再改客户端。
      // 客户端配置的备份池轮换预警也由它带出来 —— 这条路径此前把它整个丢了
      // (switchClaudeRouter 返回 { warnings },这里没接)。
      clientWarnings = applyClientSwitch('claude', () => switchClaudeRouter({ slots: true }), ROUTER_ID);
    } catch (e) {
      // 槽位那一步已经落盘了(它排在最前),所以要跟着退回去 ——
      // 否则"应用失败"之后槽位表里已经多了一套指向新渠道的槽,而渠道库那边什么都没变。
      slotMap = previous;
      try { saveSlots(); } catch { /* 尽力而为;内存与盘上至多多了一次等价写入 */ }
      throw e;
    }
  }
  // 这一条不是 HTTP 路径(configureClaudeSplit 被拆分配置与 CLI 两处调用),所以这里把预警
  // 挂在自己的返回体上给调用方 —— 不取就会漏到**下一次**写渠道库的那个请求的提示里,
  // 而那次操作根本没动过渠道库。见 drainStoreWarnings。
  //
  // 本函数**不自己 drain**:这条路径上唯一写渠道库的地方是 applyClientSwitch,它已经取走了
  // 那一份并并进自己返回的 warnings(客户端配置那份也在里面)。这里原来还留着一句
  // `...(drainStoreWarnings() || [])`,注入实测证明它是死代码(删掉全绿)—— 因为本函数里
  // 那次 saveSlots 走的是不带 backup 的 saveJson,根本不产生预警。
  const warnings = [...((clientWarnings && clientWarnings.warnings) || [])];
  clientWarnings = null;
  return { ok: true, applied: !!body.apply, slots: slotsPublic().claude, warnings: warnings.length ? warnings : undefined };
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
  sessionIdentity, sessionLabel, applyLabel, sessionKeyOf, bodyRouteText, compactTexts,
} = identity;

// ---------------------------------------------------------------- 会话绑定与渠道池
// 绑定表、冷却表、轮转游标与"挑哪个渠道"的决定都在 lib/routing/sessions.js 的实例里
// (见该模块头部注释)。这里只把本进程的数据文件、TTL、上限与渠道可用性判断接进去。
const sess = createSessionStore({
  sessionsFile: SESSIONS_FILE, ttlMs: SESSION_TTL_MS, max: SESSION_MAX,
  cooldownMs: COOLDOWN_MS, loadJson, saveJson,
  storeOf: app => storeOf(app), providerEligible: id => providerEligible(id),
  // 去抖落盘失败时的出口。库不自己写日志(它不该决定日志长什么样),这里接上本进程的格式,
  // 并且**接住**它 —— 不接就是一个 uncaughtException(实测过,见 mutateSessions 的注释)。
  // 这条日志本身也是必要的:本次改动没落盘,而它要等到下一次落盘才有机会补上。
  onSaveError: e => console.error(`[sessions] 会话绑定落盘失败(本次改动会在下次落盘时重试): ${(e && e.message) || e}`),
});

// 渠道可用性:冷却表 + 上游健康。冷却表由 lib/routing/sessions.js 持有
const inCooldown = id => sess.inCooldown(id);
const providerEligible = id => !inCooldown(id) && health.eligible(id);
const markCooldown = (providerId, status) => sess.markCooldown(providerId);
const pruneSessions = () => sess.prune();

// 立即落盘(退出路径)
function flushSessions() { sess.flush(); }
// 控制台的会话三扇门专用:确知内存刚被改过,绕过去抖标记强制写一次(见 sessions.js 的 flush)
function flushSessionsNow() { sess.flush(true); }
function saveSessionsSoon() { sess.saveSoon(); }
function loadSessions() { sess.load(); }

// 会话绑定改动的**立即落盘 + 失败即回滚**。清空/钉定/解绑这三扇门都要走它。
//
// 为什么不能像以前那样只调 saveSoon():它是 1s 去抖 + 后台定时器,接口当场回 200
// "已清空",盘上却要等一秒;而那一秒里的落盘失败**没有人接得住**(库那边是裸 timer 抛错,
// 实测就是一个 uncaughtException)。于是内存里会话没了、盘上还在,重启全部复活。
// 实测(探针让 sessions.json 的原子替换抛 EACCES):`DELETE /api/sessions` → 200
// `{"ok":true,"cleared":true}`,内存 2→0 条,盘上仍是 2 条。
//
// mutate 里改的是内存(先取 snapshot 供回滚),返回后立刻同步落盘:
//   · 成功 —— 顺带 downgrade 掉那个可能还挂着的去抖定时器(flush 自己会清)
//   · 失败 —— 把内存**整份**退回改动前的绑定表,再如实抛 5xx
// 绑定表在内存里就是个 Map,整份快照的代价可以忽略;这样回滚是精确的,不需要逐项逆操作。
function mutateSessions(mutate) {
  const before = new Map(sess.sessions);
  mutate();
  try { flushSessionsNow(); }
  catch (e) {
    sess.sessions.clear();
    for (const [k, v] of before) sess.sessions.set(k, v);
    throw Object.assign(new Error('写入会话绑定失败: ' + ((e && e.message) || e)), { statusCode: 500 });
  }
}

// 渠道级、与本次载荷无关的失败:换一条候选渠道重打可能就好了。
// 429 限流、5xx 上游故障是老面孔;402 是「这家池子的额度跑干了」
// (AgentRouter 等聚合站的 Budget pool 按放量窗口计费,窗口外恒 402),
// 语义上与 429 同类——错峰的另一家渠道此刻可能正好有量,不换就是白等。
const retryableStatus = status => status === 429 || status === 402 || status >= 500;
function errorClass(status, code = '') {
  if (code) return ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET'].includes(code) ? code.toLowerCase() : 'network_error';
  if (status === 401 || status === 403) return 'authentication';
  if (status === 429) return 'rate_limit';
  if (status === 402) return 'budget_exhausted';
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
const sessionRecord = key => sess.sessions.get(key);

// ---------------------------------------------------------------- 请求日志
// 环形缓冲 + 落盘 + 白名单 + 脱敏 + 累计器都在 lib/observability/request-log.js 里;
// 这里只建**一个实例**(不是模块级单例:实例持有 file/capacity/时钟/secrets 取值函数,
// 测试与将来的多实例都要能各建各的)并把上面那几个真值传进去。
// secrets 必须传**函数**:见 channelSecrets 的注释(启动期快照漏新渠道)。
const requestLog = createRequestLog({
  file: LOG_FILE, capacity: RING_SIZE, maxBytes: LOG_ROTATE_BYTES, secrets: channelSecrets,
  retentionDays: envInt('MIXR_LOG_RETENTION_DAYS', 30, 0, 36500),
  compress: process.env.MIXR_LOG_COMPRESS === 'on',
  onError: (error, ctx) => console.error(`[log] ${ctx.op} 落盘失败(${ctx.file}): ${error.message}`),
});

// 运行期日志清理:启动即清一次(处理停机期间攒下的旧日志),之后周期性再清。
// 清理逻辑全在 lib/log-retention.js(带锁,可与 `mixctl gc` 并发而不互撞);这里只负责调度。
// 失败一律吞掉并告警一次:清理是后台维护,不该让一条清不掉的旧日志影响转发。
function sweepLogsNow(trigger) {
  if (LOG_RETAIN_DAYS <= 0) return null;
  const r = sweepLogs({ directory: path.dirname(LOG_FILE), retainDays: LOG_RETAIN_DAYS });
  if (r.errors && r.errors.length) console.error(`[retention] 日志清理有失败项(${trigger}): ${r.errors.join(', ')}`);
  else if (r.responses && (r.responses.removed || r.responses.truncated)) console.log(`[retention] ${trigger}:清理 responses 归档 ${r.responses.removed} 个(约 ${Math.round((r.responses.bytes || 0) / 1048576)}MB,保留 ${LOG_RETAIN_DAYS} 天)${r.responses.truncated ? ',单轮限额已满,稍后继续' : ''}`);
  return r;
}
let retentionTimer = null;
// 命中单轮限额(启动时撞上几万目录的积压)时用短周期追赶,把积压尽快清完;
// 追平后回到常规的长周期,不空转。
const RETENTION_CATCHUP_MS = Math.min(RETENTION_SWEEP_EVERY_MS, 30 * 1000);
function retentionTick() {
  const r = sweepLogsNow('周期');
  if (r && r.responses && r.responses.truncated) { scheduleRetention(RETENTION_CATCHUP_MS); return; }
  scheduleRetention(RETENTION_SWEEP_EVERY_MS);
}
function scheduleRetention(ms) {
  if (retentionTimer) clearTimeout(retentionTimer);
  retentionTimer = setTimeout(retentionTick, ms);
  if (retentionTimer.unref) retentionTimer.unref();   // 别用清理定时器钉住进程退出
}
function startLogRetention() {
  if (LOG_RETAIN_DAYS <= 0 || retentionTimer) return;
  const first = sweepLogsNow('启动');
  // 积压未清完:短周期接着清;清完则按常规长周期走
  scheduleRetention(first && first.responses && first.responses.truncated ? RETENTION_CATCHUP_MS : RETENTION_SWEEP_EVERY_MS);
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
// 诊断只读装配:不经 /api/state、sessionList 或任何会剪枝/落盘的会话入口。
const explainRoute = createExplainer({
  getRoutes: () => routes, storeOf: app => storeOf(app),
  resolveSlot: (app, modelIn) => resolveSlot(app, modelIn), findProvider, providerApp,
  slotExists: (app, modelIn) => Object.keys(slotMap[app] || {})
    .some(name => slotAlias(app, name) === String(modelIn || '').trim().toLowerCase()),
  listPools: () => sess.pools, inCooldown, healthEligible: id => health.eligible(id),
  sessionSnapshot: () => ({ bindings: sess.sessions, now: Date.now(), ttlMs: SESSION_TTL_MS, max: SESSION_MAX }),
  uiPort: UI_PORT,
});

// 目标模型带 [1M] 后缀 → 去掉后缀并追加 1M beta 头。
// 实现与它踩过的两个坑(headers 必须真传进来、beta 头是清单不是开关)都在 lib/model-suffix.js。
// BETA_1M 同处导出,这里不再另留一份常量。

// 错误体的两个形状(Anthropic / OpenAI 由端点决定)在 lib/http/proto-error.js。
// 这两个函数被测试按形状逐字对照(test/routing-preview-q3.test.js),所以运行时取的是模块里
// 那一份,本文件不留第二份实现——两份一旦分叉,预览的 error.code 就会与实跑对不上。
const { anthropicError, openaiError, protoError } = protoErrorLib;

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

// OpenAI 双协议转换层(Responses ⇄ Chat)。require 不读配置、不起监听。
const { responsesToChat, chatJsonToResponses, streamChatAsResponses, emitResponsesSse,
        chatToolChoice, extractUsageOpenAI, lastNum } = wireOpenai;

const extractUsageFor = (wire, text) => wire === 'anthropic' ? extractUsage(text) : extractUsageOpenAI(wire, text);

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

  // 读体(上传缓冲、深度守卫、JSON 解析、超限后的有界排空)整体在 lib/http/body.js。
  // 这里只提供本入口特有的四样东西:字节上限、排空预算/时限、两种计数回调、以及协议错误体的形状。
  // 413 的**发法**也在模块里统一(收完/超预算/超时才发,发一次),调用方只给"怎么报"。
  httpBody.readProxyBody(req, res, {
    limit: BODY_LIMIT, drainExtra: BODY_DRAIN_EXTRA, drainMs: BODY_DRAIN_MS,
    onTooLarge: () => protoError(res, ep.app, 413, 'invalid_request_error', `请求体超过 ${Math.floor(BODY_LIMIT / 1024 / 1024)}MB 上限`),
    onDrainAbort: () => { bodyDrainAborts++; },
    onDrainTimeout: () => { bodyDrainTimeouts++; },
  }, (raw, size) => {
    // 深度先查、再 parse、再判是不是对象(判据与实现都在 lib/http/body.js 的 parseJsonBody;
    // 错误体形状由 protoError 决定)。
    let body;
    try {
      body = httpBody.parseJsonBody(raw, { proxy: true, invalid: msg => Object.assign(new Error(msg), { statusCode: 400 }) });
    } catch (e) {
      return protoError(res, ep.app, 400, 'invalid_request_error', e.message);
    }

    const modelIn = body.model || '';
    const ident = sessionIdentity(req, body, ep.app);
    const label = sessionLabel(body, ep.app);
    const sessionRouting = sessionConfig.routingOf(sessionRecord(ident.key));
    // 内容分流(when.body)只看「system/instructions + 最后一条消息」,不看整段历史:
    // 整包 body 里带着全部对话,历史里偶然出现一次触发短语(比如把规则原文引用了一遍)
    // 就会让此后每条请求都改道,而且是永久性的——历史每轮都重发。实测踩过。
    // 压缩类请求的指令就在最后一条消息里,照旧命中。只在真有 when.body 规则时才拼。
    let routeLower;
    const bodyText = () => routeLower ?? (routeLower = bodyRouteText(body).toLowerCase());
    const resolved = resolveRoute(modelIn, {
      session: ident.key, sessionRouting, ua: req.headers['user-agent'], token: clientToken(req), bodyText,
      compactTexts: () => compactTexts(body),
    }, ep.app);
    const compactPin = compactLib.hasKeyPin(resolved.rule);
    // 专用 Key 失效就明确拒绝，不能默默退回渠道的生效账号。
    if (compactPin && !compactLib.pinnedProvider(resolved.rule, storeOf(ep.app)))
      return protoError(res, ep.app, 503, 'provider_key_unavailable_error', '压缩专用 Key 不可用，请在控制台重新选择');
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
    let selectedKey;
    try { selectedKey = sessionConfig.selectSessionKey(target.member.provider, resolved, sessionRouting); }
    catch (e) { return protoError(res, ep.app, 503, 'provider_key_unavailable_error', e.message); }
    const wasSticky = target.sticky && !target.rebind;
    const ordered = [target.member]
      .concat(selectedKey.pinned ? [] : members.filter(m => m.provider.id !== target.member.provider.id))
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
    const archiveRequestId = RESPONSE_ARCHIVE_ON ? crypto.randomUUID() : '';
    // 请求体字节数由 readProxyBody 一并给出(它才是收字节的那一方),这里不再自己数一遍
    const rawLen = size;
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
      slot: resolved.slot || '', key_id: '', key_source: '',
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
      // 配置保存会替换会话对象；在途响应只累加当前记录，不复活被删除的会话。
      const currentSession = sessionRecord(ident.key);
      if (currentSession) {
        currentSession.reqs = (currentSession.reqs || 0) + 1;
        currentSession.inTok = (currentSession.inTok || 0) + (entry.in || 0);
        currentSession.outTok = (currentSession.outTok || 0) + (entry.out || 0);
        currentSession.lastUsed = Date.now();
      }
      saveSessionsSoon();
      // append 是同步的:先于客户端看到终态 —— 现有的 /api/logs 即时可见性靠这一点
      requestLog.append(entry);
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
      const member = ordered[i];
      // 每次尝试重查 Key 清单；会话配置则使用请求入口的快照。
      let keyChoice;
      try {
        const latest = storeOf(ep.app).find(p => p.id === member.provider.id);
        keyChoice = sessionConfig.selectSessionKey(latest || { id: member.provider.id, enabled: false }, resolved, sessionRouting);
        // 未固定 Key 的在途请求保留原候选快照；删除渠道不能让重试拿着空 URL 崩溃。
        if (!latest && !keyChoice.pinned)
          keyChoice = sessionConfig.selectSessionKey(member.provider, resolved, sessionRouting);
      } catch (e) {
        entry.ms = Date.now() - started;
        entry.status = 503; entry.err = e.message; entry.err_class = 'provider_key_unavailable';
        finalize();
        return sendErr(503, 'provider_key_unavailable_error', entry.err, entry.err_class);
      }
      // 固定账号一旦被选中，本请求不再尝试别的渠道/账号。
      if (keyChoice.pinned) ordered.length = i + 1;
      entry.key_id = compactPin ? resolved.rule.key_id : keyChoice.key_id;
      entry.key_source = compactPin ? 'compact' : keyChoice.key_source;
      const provider = compactPin ? compactLib.pinnedProvider(resolved.rule, storeOf(ep.app)) : keyChoice.provider;
      if (compactPin && (!provider || provider.id !== member.provider.id)) {
        entry.ms = Date.now() - started;
        entry.status = 503; entry.err = '压缩专用 Key 不可用，请在控制台重新选择';
        entry.err_class = 'provider_key_unavailable';
        finalize();
        return sendErr(503, 'provider_key_unavailable_error', entry.err, entry.err_class);
      }
      const wire = wireOf(provider, ep.app);
      // 原生 Responses 压缩只能落到 responses 协议渠道:chat 网关没有 /v1/responses/compact 这个
      // 端点,硬发过去只会被上游当成未知路径。同一池里还有别的候选就先换一个;全都不是
      // responses 就明确 501 —— 报 502「上游失败」会把"这条路由配错了"说成"上游坏了"。
      // 注意这一跳在 netAttempts++ **之前**:没打出去的候选不算一次上游调用。
      if (ep.kind === 'responses/compact' && wire !== 'responses') {
        if (i + 1 < ordered.length) return tryCandidate(i + 1);
        entry.ms = Date.now() - started;
        entry.status = 501; entry.err = 'Chat 渠道不支持原生 Responses 压缩，请选择 Responses 渠道';
        entry.err_class = 'unsupported_compaction';
        finalize();
        return sendErr(501, 'invalid_request_error', entry.err, entry.err_class);
      }
      netAttempts++;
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
        ? JSON.stringify(wireChat.anthropicToChat({ ...body, model }, { stats: convStats }))
        : conv
        ? JSON.stringify(wireResponses.anthropicToResponses({ ...body, model }, { promptCacheKey: convKey, stats: convStats }))
        : wire === 'anthropic' && ep.kind === 'messages'
        ? JSON.stringify({ ...body, model, stream: true }) // 见 upstreamStream 注释:非流客户端由响应侧攒整包回
        : JSON.stringify({ ...body, model });
      if (conv) { entry.think = convStats.think || 0; entry.reasoning = convStats.reasoning || 0; }
      // 记录实际发往上游的档位，转换线以转换结果为准。
      entry.effort = convStats.effort || (wire === 'anthropic' && body.output_config && body.output_config.effort) || '';
      entry.attempts = netAttempts;
      entry.provider = provider.name;
      entry.model_out = model;
      entry.wire = wire;

      let archive = null, archiveEnded = false, archiveStream = upstreamStream;
      let archiveStatus = 0, receivedResponse = false;
      // 每次 HTTP 尝试分开记录；仅保存上游返回内容，不保存请求头与 prompt。
      if (RESPONSE_ARCHIVE_ON) {
        try {
          archive = createResponseArchive({
            enabled: true, directory: RESPONSE_ARCHIVE_DIR, provider: provider.id, format: wire, stream: upstreamStream,
            metadata: { requestId: archiveRequestId, attempt: netAttempts, model, modelIn,
              sessionHash: crypto.createHash('sha256').update(String(ident.key)).digest('hex'),
              rule: entry.rule, app: ep.app, kind: ep.kind, providerName: provider.name },
            secrets: () => [clientToken(req), ...channelSecrets()].filter(x => typeof x === 'string' && x.length),
            onError: () => console.error('[response-archive] 归档失败；本次返回不受影响'),
          });
        } catch { console.error('[response-archive] 无法建立归档；本次返回不受影响'); }
      }
      const finishArchive = (complete, errorClass = '') => {
        if (!archive || archiveEnded) return;
        archiveEnded = true;
        Promise.resolve(archive.finish({ status: archiveStatus, complete, errorClass, stream: archiveStream }))
          .catch(() => console.error('[response-archive] 归档收尾失败'));
      };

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
        agent: transportAgent(upstream.protocol, provider),
        // 首字节(响应头)超时;流式与非流式预算不同(见 firstHeaderTimeoutFor),
        // 之后再由空闲看门狗、非流式 body 计时和端到端总 deadline 兜住
        timeout: firstHeaderMs,
      }, cres => {
        receivedResponse = true;
        archiveStatus = cres.statusCode;
        archiveStream = String(cres.headers['content-type'] || '').includes('text/event-stream');
        if (archive) cres.on('data', chunk => archive.write(chunk));
        cres.once('end', () => finishArchive(cres.complete, cres.statusCode >= 400 ? errorClass(cres.statusCode) : ''));
        cres.once('error', () => finishArchive(false, clientClosed ? 'cancelled' : 'stream_error'));
        cres.once('close', () => finishArchive(false, clientClosed ? 'cancelled' : 'stream_aborted'));
        if (done) { cres.resume(); return; }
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
        // 上游整体性故障(5xx / 限流 / 额度耗尽)时,趁还没给客户端写任何字节重来:
        // 转换场景先在同一个渠道里换一代 prompt_cache_key(坏上游渠道会被亲和钉住),
        // 次数用完再换池里的下一个渠道
        if (retryableStatus(cres.statusCode) && ((conv && convRetries < CONV_RETRIES) || i + 1 < ordered.length)) {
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
            collect.bufferText(cres, text => {
              // 同 anthropic 线:上游给的原因要落进日志,否则只剩一个光秃秃的状态码
              entry.err = errLineOrPlaceholder(cres.statusCode, text);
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
            collect.bufferText(cres, text => {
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
        // claude 客户端 + 需翻译的上游 = 现场翻译(响应/SSE 翻回 Anthropic,错误也翻成 Anthropic 形状)。
        // chat 与 responses 两条线**除下表三处外逐字节相同**,原来各写一遍靠注释提醒同步;
        // 现在只有这张表不同:
        //   relay       —— 把上游 SSE 喂给 AnthropicStream 的那个函数
        //   convertXxx  —— 两条线各自的转换函数
        //   afterRetry  —— 同渠道重试前的额外动作:chat 线没有,responses 线要换一代 cache key
        // 判定顺序与拆分前一致:先 chat+messages,再 conv(此时只剩 responses+messages)。
        const translateLine =
          wire === 'chat' && ep.kind === 'messages'
            ? { relay: wireChat.relayChatStream, convertError: wireChat.chatErrorOf, convertMessage: wireChat.chatToAnthropic, afterRetry: null }
            : conv
              ? { relay: wireResponses.relayAnthropicStream, convertError: wireResponses.responsesErrorOf, convertMessage: wireResponses.responsesToAnthropic,
                  afterRetry: () => rotateConvCacheGen(sessKey, provider.id) }
              : null;
        if (translateLine) {
          const translator = createAnthropicTranslator({
            convertError: translateLine.convertError,
            convertMessage: translateLine.convertMessage,
          });
          if (cres.statusCode >= 400) {
            collect.bufferText(cres, text => translator.replyUpstreamError({
              entry, res, headers: outHeaders, text, status: cres.statusCode, finishEntry, errLine, clip,
            }));
            return;
          }
          if (isSse) {
            // 客户端要非流:上游照发流式,收进内存攒成整包 JSON 再回(见 upstreamStream 注释)。
            // 心跳注释绝不能开:攒包期间真 res 还没写头,塞进一个字节就把非流响应毁了
            const sink = body.stream ? null : wireResponses.memorySink();
            translateLine.relay(cres, sink ? sink.res : res, model, {
              mayRetry: !res.headersSent && convRetries < CONV_RETRIES, headers: outHeaders, tools: body.tools,
              onCommit: body.stream ? startKeepAlive : null, // 真提交给客户端了,从这一刻起补心跳
            }).then(r => {
              // 客户端已经走了就别再重打一遍:那是在为没人接收的请求烧渠道额度
              if (r && r.retryable && !clientClosed && !res.destroyed && !deadlineHit) {
                convRetrying = true; convRetries++;
                if (translateLine.afterRetry) translateLine.afterRetry();
                entry.attempts = netAttempts;
                clearAttemptTimers(); // 这一发上游已经交给别人的 res,别让它 240s 后再来改这条日志
                return tryCandidate(i);
              }
              // 收尾那一整段在 lib/wire-anthropic-translator.js,两条线共用一份
              return translator.endBufferedStream({
                entry, res, headers: outHeaders, model, clientClosed, sink, r,
                finishEntry, disarmIdle, setResponseDone: () => { responseDone = true; }, collect,
              });
            });
            return;
          }
          collect.bufferText(cres, text => translator.endWholeJson({
            entry, res, headers: outHeaders, model, text, tools: body.tools,
            bodyStream: body.stream, finishEntry, startKeepAlive,
          }));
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
          collect.bufferText(cres, text => {
            // 取值这段与两条翻译线共用(见 lib/upstream-error-text.js);但**落日志用哪种写法、
            // 回客户端走 sendErr 还是手写错误体,本线有意与那两条不同**(见 err-text.js 的说明)
            const detail = upstreamErrorText(text);
            const why = errBodyText(detail);
            // 日志里也得留下上游给的原因。以前这里只发客户端、不写 entry.err,
            // 于是线上 649 条 5xx 里 613 条 err 是空串——事后翻日志只知道"某渠道 500"，
            // 不知道上游说了什么(限流?模型下线?区域故障?),排查等于从零开始。
            // 必须在 finishEntry() **之前**赋值:它负责把这一条写进 requests.jsonl
            entry.err = errLineOrPlaceholder(cres.statusCode, detail);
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
          // 攒样给 usage 用:必须**头尾都留**。原始实现只留前 1MB,而 usage 在流末尾
          // (Anthropic 的真值在 message_delta),长回答一越过 1MB 就整条记成 in=0/out=0
          // —— requests.jsonl 是用量审计的唯一依据,而长回答恰是最贵的那批。
          // 见 lib/upstream/collect.js 的 headTailUsage。
          collect.headTailUsage(cres, res, text => {
            finishEntry(extractUsageFor(wire, text));
            try { res.end(); } catch {}
          });
        } else {
          collect.bufferAndForward(cres, res, text => {
            const u = extractUsageFor(wire, text);
            // count_tokens 只有输入,别被响应体里别处的数字带偏
            if (ep.kind === 'count_tokens') u.in = Number((text.match(/"input_tokens"\s*:\s*(\d+)/) || [0, 0])[1]);
            finishEntry(u); try { res.end(); } catch {}
          });
        }
      });
      // 见上面 try:transport.request 同步抛时不能把这一次请求吞掉。定时器已经建好,要先拆。
      } catch (e) {
        finishArchive(false, 'request_error');
        clearAttemptTimers();
        releaseBreaker('failure', (e && e.code) || (e && e.message) || 'request error', 0);
        if (clientClosed) return;
        return nextOrFail(0, (e && (e.code || e.message)) || '上游请求构造失败', 'network_error');
      }
      activeReq = creq;
      creq.once('close', () => {
        if (!receivedResponse) finishArchive(false, clientClosed ? 'cancelled' : 'network_error');
      });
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

// backupFile 已迁到 lib/config-backup.js(名字模板与保留池规则是三处共读的契约,注释随它搬走)

// 备份前的保留池预警(见 lib/backup/pool-watch.js)。三个调用点都走它,免得各写一遍措辞。
// 只在真要删东西时才出声:池没满时是静默的,否则每切一次渠道就喊一句,真出事那次会被淹掉。
//
// 两个出口都要给:
//   · console.warn —— 服务端日志,事后排查用。
//   · **返回值** —— 调用它的那条 HTTP 写路径要把 warnings 一路带进响应体;不给返回值,
//     预警就只有服务端看得见,而"池满了、你那份最老的被清了"这件事,该看见的人正坐在
//     控制台前点按钮。备份池默认只留 5 份,轮换是常态而不是异常。
function backupWithWatch(file) {
  const warnings = [];
  const bak = backupFile(file, {
    onWarn: msg => { console.warn(`[mixrouter] ${msg}`); warnings.push(msg); },
  });
  return { bak, warnings };
}

function switchClaude(p) {
  // 标了 wire_api:'responses'/'chat' 的渠道只挂 Codex/OpenAI 型通道,上游根本没有 /v1/messages:
  // 直连写进去等于把客户端写坏(而且界面上还显示切换成功)。拒绝,让它走路由模式。
  if (wireOf(p, 'claude') !== 'anthropic')
    throw Object.assign(new Error(`该渠道标了 wire_api: ${wireOf(p, 'claude')}(模型只挂在 Codex/OpenAI 型通道上),直连后 Claude Code 的 /v1/messages 必然失败;请改用控制台的「路由模式」经本机代理转发`), { statusCode: 400 });
  let cfg = readClientConfig(CLAUDE_SETTINGS).cfg;
  const { warnings } = backupWithWatch(CLAUDE_SETTINGS);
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
  writeFileAtomic(CLAUDE_SETTINGS, JSON.stringify(cfg, null, 2) + '\n');
  return { warnings };
}

// TOML 基本字符串与顶层键读取:本地一侧由 lib/codex-config.js 提供(quote/topLevel),
// main 一侧是 lib/toml.js(main 的 tomlStr/codexTopLevel)。合并时**只留一套** —— 两套若各写
// 各的,读与写对同一份 TOML 的认法就会漂移(本轮又踩了一次:缩进顶层键一边认一边不认)。
// codexTopLevel 保留这个壳,是因为导出面(test/codex.test.js 与 module.exports)按这个名字取。
const tomlStr = codexConfig.quote;
const codexTopLevel = codexConfig.topLevel;

// Codex 配置写入的事务收尾:能力目录(prepared.file / prepared.sourceFile)与配置正文
// 三份文件各自"内容变了才备份 + 原子落盘",任何一份都没变就不碰它 —— 不产生空备份。
function commitCodexConfig(before, text, prepared) {
  fs.mkdirSync(path.dirname(CODEX_CONFIG), { recursive: true });
  if (prepared) {
    let previous = '';
    try { previous = fs.readFileSync(prepared.file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (previous !== prepared.content) { backupWithWatch(prepared.file); writeFileAtomic(prepared.file, prepared.content); }
    const source = JSON.stringify({ source: prepared.source }, null, 2) + '\n';
    let oldSource = '';
    try { oldSource = fs.readFileSync(prepared.sourceFile, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (oldSource !== source) { backupWithWatch(prepared.sourceFile); writeFileAtomic(prepared.sourceFile, source); }
  }
  if (text !== before.text) { backupWithWatch(CODEX_CONFIG); writeFileAtomic(CODEX_CONFIG, text); }
}

// 控制台「Codex」页的两个动作:同步能力目录 / 设置推理档位。都要求 revision 对得上 ——
// 面板是只读渲染的,用户点了保存说明他看到的版本就是落盘依据;对不上就必须让他刷新,
// 否则会把外部(或另一个面板)刚改的内容按旧快照覆盖掉。
function updateCodexConfig(options) {
  const before = codexConfig.read(CODEX_CONFIG);
  if (typeof options.revision !== 'string' || options.revision !== before.revision)
    throw Object.assign(new Error('Codex 配置已变化或缺少版本号，请刷新后重试'), { statusCode: 409 });
  if (before.document.get('profile')) throw codexConfig.invalid('当前使用 Codex profile，未改写全局配置');
  let prepared = null;
  const top = {};
  if (options.action === 'sync_catalog') {
    prepared = codexConfig.prepareCatalog(CODEX_CONFIG, before.document, slotsPublic().codex);
    if (!prepared) throw codexConfig.invalid('没有配置本地模型目录；不会凭空生成模型能力');
    top.model_catalog_json = path.basename(prepared.file);
  } else if (options.action === 'reasoning') {
    const effort = options.model_reasoning_effort;
    const levels = liveState().codex.main?.reasoning_levels || [];
    if (effort !== null && (typeof effort !== 'string' || !levels.includes(effort)))
      throw codexConfig.invalid('推理档位必须来自当前模型的本地能力目录，或设为自动');
    top.model_reasoning_effort = effort;
  } else throw codexConfig.invalid('未知 Codex 配置操作');
  commitCodexConfig(before, codexConfig.patch(before.text, { top }), prepared);
  return { ok: true, codex: liveState().codex, unknown_aliases: prepared?.unknown || [] };
}

// 往 ~/.codex/config.toml 写一个渠道 section(外科手术):
//   1) 先整体删掉以前写入的 mixr-* section(用户自己的 section 一律不碰;
//      被 profile 引用的 mixr-* 保留 —— 删掉会让那份 profile 直接失效)
//   2) 顶层 model / model_provider / review_model 原位替换;没有就插到文件最前
//   3) 追加/更新 model_providers.<section>(沿用本机已验证的 bearer-token 模式,不依赖 auth.json)
// 解析不了的 TOML 一律拒绝写(codexConfig.read 抛),不以空配置覆盖原文件。
function writeCodexConfig({ section, name, base_url, api_key, wire_api, model, keepModel, reviewModel, syncCatalog = false, expectedRevision }) {
  const before = codexConfig.read(CODEX_CONFIG);
  if (expectedRevision && expectedRevision !== before.revision)
    throw Object.assign(new Error('Codex 配置已被外部修改，请刷新后重试'), { statusCode: 409 });
  if (before.document.get('profile')) throw codexConfig.invalid('当前选择了 Codex profile，请先确认 profile 配置；未改写全局配置');
  const prepared = syncCatalog ? codexConfig.prepareCatalog(CODEX_CONFIG, before.document, slotsPublic().codex) : null;
  const text = codexConfig.patch(before.text, {
    top: { model: keepModel && before.document.get('model') ? before.document.get('model') : model,
      model_provider: section, review_model: reviewModel,
      ...(prepared ? { model_catalog_json: path.basename(prepared.file) } : {}) },
    section, provider: { name, base_url, wire_api: wire_api || 'responses', requires_openai_auth: false, experimental_bearer_token: api_key },
  });
  commitCodexConfig(before, text, prepared);
}

function switchCodex(p) {
  if (p.wire_api === 'chat') throw codexConfig.invalid('Codex 只使用 Responses；Chat 渠道请绑定槽位并使用路由模式，不能直接写入客户端');
  const before = codexConfig.read(CODEX_CONFIG);
  const model = p.model || (p.models && p.models[0]) || '';
  // 旧配置里的 review_model 若还是本产品写的 mixr- 别名,直连时必须一起改掉:
  // 留着别名而 model_provider 已经换成真实渠道,审查模型会指向一个不存在的 provider。
  const review = before.document.get('review_model');
  writeCodexConfig({ section: 'mixr-' + p.id, name: p.name, base_url: codexConfig.baseURL(p.base_url),
    api_key: p.api_key, wire_api: p.wire_api || 'responses',
    model, ...(typeof review === 'string' && review.startsWith('mixr-') ? { reviewModel: model } : {}) });
}

// 路由模式:把客户端指向本机代理,流量开始按路由规则分发
//   Claude Code → settings.json 的 env(模型名/槽位保持不动,路由就靠它匹配)
//   Codex      → config.toml 顶层 model_provider 换成 mixr-router,顶层 model 保持不动
// options.slots = true 时按当前槽位表同步 Claude 的槽位 env:
//   已配置的槽写别名(mixr-…),没配置的槽只清理以前写入过的别名残留,用户手设的真实模型名不动
function switchClaudeRouter(options = {}) {
  let cfg = readClientConfig(CLAUDE_SETTINGS).cfg;
  const { warnings } = backupWithWatch(CLAUDE_SETTINGS);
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
  writeFileAtomic(CLAUDE_SETTINGS, JSON.stringify(cfg, null, 2) + '\n');
  return { warnings };
}
function switchCodexRouter(options = {}) {
  const { text } = codexConfig.read(CODEX_CONFIG);
  const cur = codexTopLevel(text, 'model');
  const fallback = (store.codex.find(p => p.enabled !== false && p.model) || {}).model || '';
  let model = cur || fallback, reviewModel;
  if (options.slots) {
    // 两个槽位都要先验证再动客户端配置:主槽缺 provider / 子代理槽指了个没有 Key 的渠道,
    // 写进 config.toml 之后 Codex 启动才报错,那时用户已经看不到是哪一步配错了。
    for (const name of ['main', 'reviewer']) {
      const slot = resolveSlot('codex', slotAlias('codex', name));
      if (!slot || !slot.provider || slot.provider.enabled === false || !slot.model || !slot.provider.api_key) {
        const err = new Error(`Codex ${name} 槽位须绑定已启用、有模型名和 API Key 的渠道`);
        err.statusCode = 400;
        throw err;
      }
    }
    model = slotAlias('codex', 'main');
    reviewModel = slotAlias('codex', 'reviewer');
  }
  writeCodexConfig({ section: ROUTER_SECTION, name: `mixrouter(经 :${PROXY_PORT} 路由)`,
    base_url: ROUTER_URL + '/v1', api_key: ROUTER_TOKEN, wire_api: 'responses',
    model, reviewModel, keepModel: !options.slots, syncCatalog: !!options.slots, expectedRevision: options.revision });
}
function switchRouter(app, options = {}) {
  if (app === 'zcode') return switchZcodeRouter(options);
  if (app === 'codex') return switchCodexRouter(options);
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

  // Codex 侧的状态由 lib/codex-config.js 的 state() 给出:它按 **TOML 文档结构**读,
  // 而不是按正则抠一段正文。main 原来那版用 `\[model_providers\.<id>\][^\[]*` 去匹配 section,
  // 读不到"这个 section 属于谁、profile 是否引用了它、能力目录有没有覆盖这个别名",
  // 而控制台要报的正是这些(渠道停用/未同步/协议不支持)。两套并存会让面板与写入
  // 各说各话,这里统一到一套。
  live.codex = codexConfig.state(CODEX_CONFIG, { current: current.codex, providers: store.codex,
    routerURL: ROUTER_URL, routerToken: ROUTER_TOKEN, slots: slotsPublic().codex });
  live.zcode = liveZcodeState();
  return live;
}

// ---------------------------------------------------------------- 渠道连通性测试
// testProvider 的编排在 lib/provider-test.js(先探隧道再探上游),
// 隧道探测在 lib/upstream-proxy-check.js,两个协议上游探测在 lib/upstream-probe.js。
// 本文件不再留实现——探活的两条坑(responses 线的路径规则、anthropic 线的 headers 必须先建好)
// 都写在那边。

// ---------------------------------------------------------------- 控制台
function maskKey(k) {
  if (!k) return '';
  return k.length > 12 ? k.slice(0, 6) + '…' + k.slice(-4) : '***';
}
// 旧式单 Key 渠道与压缩选择共用同一个合成 ID。
function publicProvider(p) {
  const { api_key, keys, ...rest } = p;
  const ring = ringOf(p);
  return { ...rest, key_masked: maskKey(api_key), has_key: !!api_key,
    keys: ring.map(k => ({ id: k.id, label: k.label, key_masked: maskKey(k.key), enabled: k.enabled !== false })),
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
  // JSON 响应体的发送在 lib/http/respond.js(控制台侧的 { error: ... } 形状)。
  // 这里的 send 是它的 200/任意码出口;sendErr 走同一套,省得每处手写 writeHead。
  const send = (code, obj) => httpRespond.sendJson(res, code, obj);
  const sendErr = (code, message) => httpRespond.sendError(res, code, message);
  const url = new URL(req.url, `http://${HOST}:${UI_PORT}`);
  const p = url.pathname;
  // 写操作先过跨站闸门(读接口不动:跨站读会被浏览器同源策略挡住,且它本就不返回明文密钥)
  if (req.method !== 'GET' && req.method !== 'HEAD' && crossSiteWrite(req)) {
    return sendErr(403, '拒绝跨站写入:控制台只接受同源或本机客户端的请求');
  }
  // 读体(含体积上限、深度守卫、JSON 解析、必须是非数组对象)在 lib/http/body.js。
  // 上限与"超限即销毁请求"这套控制台侧的行为留在调用点传入:代理入口的排空语义不同。
  const readObject = () => httpBody.readObject(req, {
    limit: BODY_LIMIT, invalid: zcodeConfig.invalid, isObject: zcodeConfig.isObject,
  });
  // 历史查询的游标类错误(map 定义在 lib/observability/log-history.js,与抛这些码的地方同一处)。
  // 命中即回 4xx 并返回 true;不是游标错返回 false,由调用方原样抛出。
  const sendCursorError = e => {
    const status = cursorHttpStatus(e.code);
    if (!status) return false;
    send(status, { error: e.message, code: e.code });
    return true;
  };

  // 写渠道库成功后的统一回包:**必须**先把预警取出来(它顺带清空暂存,连调两次第二次就
  // 什么也拿不到了;不取的会把上一次的预警漏到下一次请求上)。
  // 为什么要带出去:渠道库默认只留 5 份备份,而每建/改一次渠道就写一次库,池满之后
  // **每次保存都在轮换** —— 用户的"渠道库有备份"这句话在这一次保存之后就只对最近 5 次
  // 成立了,他得当场知道,不能只写进服务端日志。
  const sendStoreOk = (extra = {}) => {
    const w = drainStoreWarnings();
    return send(200, { ok: true, ...extra, ...(w ? { warnings: w } : {}) });
  };

  Promise.resolve().then(async () => {
    // ---- 路由预览(POST 只为携带上下文,仍过 readObject 与跨站闸门)
    if (req.method === 'POST' && p === '/api/routing/preview') {
      const result = explainRoute(await readObject());
      return send(result.ok ? 200 : result.error.httpStatus, result);
    }
    // ---- Codex 配置:读现值 / 两个受控写入(同步能力目录、设推理档位)。
    // 写入要求 revision 对得上,面板渲染的是只读快照,对不上就必须让用户刷新重来。
    if (req.method === 'GET' && p === '/api/codex/config') return send(200, { codex: liveState().codex });
    if (req.method === 'POST' && p === '/api/codex/config') {
      try { return send(200, updateCodexConfig(await readObject())); }
      catch (e) { return send(e.statusCode || 400, { error: e.message }); }
    }
    // ---- 状态
    if (req.method === 'GET' && p === '/api/state') {
      return send(200, {
        version: VERSION, proxy_port: PROXY_PORT, ui_port: UI_PORT,
        uptime_s: Math.floor(process.uptime()), pid: process.pid, code_revision: CODE_REVISION,
        stats: requestLog.today(),
        providers: { claude: store.claude.map(publicProvider), codex: store.codex.map(publicProvider) },
        current, live: liveState(), routes, slots: slotsPublic(),
        routes_revision: compactLib.routeRevision(routes), compact: compactLib.compactPublic(routes, store.claude),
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
    // 查询串是 URLSearchParams,得显式摊成普通对象:list() 的 limit 归一化读的是 `query.limit`,
    // 而 URLSearchParams 没有自有属性(取 query.limit 恒 undefined),直接透传会把**所有**
    // limit(含 limit=1)静默变成默认 200。摊平后 list 侧那条 limit 语义守卫才真的生效。
    if (req.method === 'GET' && p === '/api/logs') {
      const query = Object.fromEntries(url.searchParams);
      if (query.history === '1' || query.cursor) {
        try { return send(200, await requestLog.listHistory(query)); }
        catch (e) { if (!sendCursorError(e)) throw e; return; }
      }
      return send(200, requestLog.list(query));
    }
    // ---- 统计:ring 内存窗口内的全量聚合(总数/成功率/token/按组/按渠道/按模型)
    // 保留旧聚合字段，并增补明确记录的 slot；历史查询显式选择磁盘范围。
    if (req.method === 'GET' && p === '/api/stats') {
      const query = Object.fromEntries(url.searchParams);
      if (query.history === '1') {
        try { return send(200, await requestLog.summaryHistory(query)); }
        catch (e) { if (!sendCursorError(e)) throw e; return; }
      }
      const { reqs, ok, ok_rate, inTok, outTok, cache, by_app, by_provider, by_model, by_slot, scope, range } = requestLog.summary(query);
      return send(200, { reqs, ok, ok_rate, inTok, outTok, cache, by_app, by_provider, by_model, by_slot, scope, range });
    }
    // ---- Prometheus 文本指标(纯新增端点):进程生命周期 counter + 内存窗口 gauge。
    // 只读、无参数;不返回任何密钥(标签集固定 app/status_class/wire/direction/quantile/kind)。
    if (req.method === 'GET' && p === '/api/metrics') {
      const body = requestLog.metrics();
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4', 'Content-Length': Buffer.byteLength(body) });
      return res.end(body);
    }
    // ---- 备份清点(纯新增端点,只读、无参数)。backupFile 每次改写客户端配置前都复制一份
    // `.bak-mixui-<时间戳>-<随机>` 到同目录,池子满了按纯字典序删最前几个 —— 但从头到尾没有
    // 任何出口把这些备份列出来过,mixctl backups 也只服务于本机命令行。这个端点把同一份清点
    // 交给控制台用:每个备份的名字/大小/mtime/sha256 短摘要 + 下一次备份会删哪几个 + 保留上限。
    //
    // ⚠ 响应里**不得出现任何配置正文或密钥**:
    //   · 列池子只需要目录项里的**文件名**,所以这条路径根本不去读两个配置文件的内容
    //     (mixrouter.js 里读它们正文的地方只有 readClientConfig / writeCodexConfig 那几个写路径)。
    //   · 摘要算的是备份文件本身,明文不进结果;sha256 截断到 12 位十六进制,是摘要不是凭据。
    //   · 不进请求日志,也不落盘。
    // 这一条是**独立分支**,不调用别的端点、不碰 proxyHandler / 路由块 / sess. / 槽位块。
    if (req.method === 'GET' && p === '/api/backups') {
      return send(200, {
        keep: BACKUP_KEEP,
        dirs: backupTargets({ root: ROOT, home: os.homedir(), env: process.env }).map(({ id, label, file, dir }) => {
          // 目录不在(比如没装 codex 的机器上没有 ~/.codex)不是错误,是"这里查过、没有";
          // 但状态要跟着结果一起报,别把"没查成"混进"零份备份"。
          let listing;
          try { listing = listBackups({ dir, base: file, keep: BACKUP_KEEP }); }
          catch (e) { return { id, label, dir, ok: false, error: { code: e.code || 'list_failed' }, backups: [], unparsable: [], next_delete: [] }; }
          return {
            id, label, dir, ok: true,
            total: listing.total, legacy: listing.legacyCount,
            backups: listing.entries.map(e => ({
              name: e.name, size: e.size,
              // 时间用 entries 里现成的 iso(= 同一个 ts 的 ISO 写法),不在这里另造一个。
              // 三个出口都只认这一个字段名,免得同一份数据出现"iso / ts / mtime"三种时间写法。
              iso: e.iso,
              mode: e.mode.toString(8).padStart(3, '0'),
              // 短摘要。刻意不用 maskKey 的"掐头 6 位 + 去尾 4 位":那是给 api key 的写法,
              // 套在摘要上会造出一个看着像摘要、其实核对不了完整性的片段。
              sha256_12: e.sha256 ? e.sha256.slice(0, 12) : null,
              legacy: e.legacy,
            })),
            // 前缀命中但解析不出时间的名字照样占保留池名额,单独报出来 —— 它们是"池子里有谁
            // 和名字说的不一致"的唯一线索。
            unparsable: listing.unparsable.map(u => ({ name: u.name, reason: u.reason })),
            next_delete: listing.retention.wouldDeleteOnNextBackup,
            next_delete_count: listing.retention.wouldDeleteCount,
          };
        }),
      });
    }
    // ---- 渠道 CRUD(app = claude | codex)
    if (req.method === 'POST' && p === '/api/providers') {
      const b = await readObject();
      if (b.app !== undefined && !['claude', 'codex'].includes(b.app)) return sendErr(400, '渠道 app 必须是 claude 或 codex');
      const app = b.app || 'claude';
      if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return sendErr(400, 'enabled 必须是布尔值');
      if (b.wire_api !== undefined && !(app === 'claude' ? ['anthropic', 'responses', 'chat'] : ['responses', 'chat']).includes(b.wire_api))
        return sendErr(400, app === 'claude' ? 'claude 渠道的 wire_api 必须是 anthropic、responses 或 chat' : 'wire_api 必须是 responses 或 chat');
      // name 也走类型闸门:以前 String({}) → "[object Object]" 直接存成渠道名
      if (b.name !== undefined) strField(b, 'name', '渠道名');
      if (!String(b.name || '').trim() || !b.base_url) return sendErr(400, 'name 与 base_url 必填');
      if (!validBaseUrl(b.base_url)) return sendErr(400, 'base_url 必须是合法的 http(s) URL,如 https://api.example.com');
      if (app === 'codex' && !b.model) return sendErr(400, 'Codex 渠道必须填模型名');
      const id = (app === 'codex' ? 'c' : 'p') + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      // 凭据里的换行会让 transport.request 同步抛(见 authHeaderValue):写的时候就不收,
      // 并且不留"只有空白"的 key——PUT 里那是"不改动"的哨兵,存下来就成了一个永远 401 的渠道
      if (hasCtlChar(b.api_key)) return sendErr(400, 'API Key 不能包含换行或控制字符');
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
      if (b.direct !== undefined && typeof b.direct !== 'boolean') return sendErr(400, 'direct 必须是布尔值');
      if (b.direct) prov.direct = true;
      if (Array.isArray(b.keys) && b.keys.length) {
        const kr = normalizeKeys(b.keys, []);
        if (kr.error) return sendErr(400, kr.error);
        prov.keys = kr.keys;
        prov.active_key = prov.keys[0].id;
        prov.api_key = prov.keys[0].key;
      }
      try {
        withStoreRollback(() => store[app].push(prov));
      } catch (e) { return sendErr(500, '写入渠道库失败: ' + e.message); }
      return sendStoreOk({ id });
    }
    let m = p.match(/^\/api\/providers\/([^/]+)$/);
    if (m) {
      const prov = findProvider(m[1]);
      if (!prov) return sendErr(404, '渠道不存在');
      if (req.method === 'PUT') {
        const b = await readObject();
        if (b.app !== undefined && b.app !== providerApp(prov.id)) return sendErr(400, '不能改变渠道所属协议组 app');
        if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return sendErr(400, 'enabled 必须是布尔值');
        if (b.wire_api !== undefined && !(providerApp(prov.id) === 'claude' ? ['anthropic', 'responses', 'chat'] : ['responses', 'chat']).includes(b.wire_api))
          return sendErr(400, providerApp(prov.id) === 'claude' ? 'claude 渠道的 wire_api 必须是 anthropic、responses 或 chat' : 'wire_api 必须是 responses 或 chat');
        // 先在副本上改,全部校验通过再整体替换。以前是直接往 prov 上赋值:base_url 校验失败
        // 之类的 400 只让**这一项**没写进去,前面已经写进去的 enabled/base_url/name 留在内存里,
        // 下一次保存别的渠道时被一起落盘——"保存失败"却真的改了配置(还可能顺手停用渠道)。
        const next = { ...prov };
        if (providerApp(prov.id) === 'claude' && Array.isArray(next.keys)) next.keys = next.keys.map(k => ({ ...k }));
        if (b.name !== undefined) next.name = String(strField(b, 'name', '渠道名')).trim();
        if (b.base_url !== undefined) {
          if (!validBaseUrl(b.base_url)) return sendErr(400, 'base_url 必须是合法的 http(s) URL,如 https://api.example.com');
          next.base_url = String(b.base_url).replace(/\/+$/, '');
        }
        // 留空 = 不改动。判据必须先 trim 再判:以前写的是 if (b.api_key),于是 "   " 是真值,
        // 会把一把能用的 Key 换成一串空格,渠道此后永远 401,而控制台看着像"设过了"
        if (b.api_key !== undefined) {
          const k = String(b.api_key);
          if (k.trim()) {
            if (hasCtlChar(k)) return sendErr(400, 'API Key 不能包含换行或控制字符');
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
        if (b.direct !== undefined) {
          if (typeof b.direct !== 'boolean') return sendErr(400, 'direct 必须是布尔值');
          if (b.direct) next.direct = true; else delete next.direct;
        }
        // 多 Key(同渠道多账号):keys 是清单,active_key 是当前生效那把,api_key 跟着它走
        if (b.keys !== undefined) {
          // keys 必须是数组。以前非数组 → normalizeKeys 的 `Array.isArray(input)?input:[]` 返回空表
          // → kr.keys.length===0 → `delete next.keys`,把该渠道**所有账号一次擦光**并回 200:
          // 界面显示"保存成功",实际只剩当前生效那把,其余账号静默消失,没法恢复。
          if (!Array.isArray(b.keys)) return sendErr(400, 'keys 必须是数组(每项形如 {key,label})');
          // 清单里留空的行按 prev 解析回原值;老式单 Key 渠道的现存 api_key 也算 prev 的一条,
          // 这样「再加一把」不会把老 Key 挤掉(丢 Key 的根因就在这)
          const kr = normalizeKeys(b.keys, ringOf(prov));
          if (kr.error) return sendErr(400, kr.error);
          // 显式传了非空清单却解析出 0 条:那是解析问题,不是"用户想清空",不能当删除办
          if (b.keys.length && !kr.keys.length) return sendErr(400, 'keys 里没有一条有效的 Key');
          if (kr.keys.length) next.keys = kr.keys; else delete next.keys;
        }
        // active_key 必须是字符串,而且**必须真的在清单里**:以前 String({}) → "[object Object]",
        // 下面 find 找不到就退回 keys[0] —— 用户以为切换了账号,实际生效的被悄悄换成了第一把
        if (b.active_key !== undefined) {
          const ak = strField(b, 'active_key', '生效 Key');
          if (ak && Array.isArray(prov.keys) && !prov.keys.some(k => k.id === ak))
            return sendErr(400, `生效 Key "${ak}" 不在该渠道的 Key 清单里`);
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
        } catch (e) { return sendErr(500, '写入渠道库失败: ' + e.message); }
        return sendStoreOk();
      }
      if (req.method === 'DELETE') {
        const app = providerApp(prov.id);
        // 这一次删除会动**三处**状态:渠道库、槽位表、路由规则。三处必须一起成功,或者
        // 一起回到原样 —— 回滚只做一处比不做更坏。
        //
        // 以前只回滚了渠道数组:槽位与路由的引用在 `saveStore()` **之前**就已经被摘掉、
        // 并且已经各自落盘了(saveSlots / saveRoutes)。于是"写入渠道库失败"这条路径实际
        // 做的是:内存里把渠道放回去,而盘上槽位与路由里对它的引用已经没了。下一次重启,
        // 渠道回来了、绑定它的槽位是空的 —— 而 HTTP 回的是 500「删除失败」,用户以为什么
        // 都没发生。实测(2026-09-27 探针,让原子替换那一步抛 EIO):渠道确实还在,而槽位
        // 从 `{provider: id, model: 'm'}` 变成 `{provider: '', model: ''}`,规则里的
        // provider 也被清空 —— 两处都已写进盘。
        //
        // 快照必须**在 mutate 之前**取,而且必须**深拷贝**。两处都不显然:
        //   · 槽位的摘除是 `delete slotMap[g][name]` —— **原地改嵌套对象**。存引用的话,
        //     回滚时拿到的是那个已经被改过的对象(实测踩过:渠道与路由都回来了,唯独槽位
        //     还是空的)。routes 同理,它在上面也是原地改 `rule.provider`。
        //   · 渠道条目未被修改,保留原数组即可恢复顺序;push 会把被删条目挪到队尾。
        const snapshot = {
          providers: store[app],
          current: { ...current },
          slotMap: structuredClone(slotMap),
          routes: structuredClone(routes),
        };
        store[app] = store[app].filter(x => x.id !== prov.id);
        if (current[app] === prov.id) current[app] = null;
        if (current.zcode === prov.id) current.zcode = null;
        // 两处"改过没有"的标记**声明在 try 之外**:回滚分支要用它们决定写不写回盘,
        // 而那个分支在 catch 里 —— 声明在 try 内部会变成 TDZ 引用错误(实测踩到:
        // 回滚时抛 `routeChanged is not defined`,于是"回滚也失败"被误报)。
        let slotChanged = false;
        let routeChanged = false;
        // 引用该渠道的槽位一并摘除,免得别名路由到不存在的渠道
        for (const g of ['claude', 'codex']) {
          for (const [name, s] of Object.entries(slotMap[g])) {
            if (s && s.provider === prov.id) { delete slotMap[g][name]; slotChanged = true; }
          }
        }
        // ⚠ 从这里开始**每一步落盘都可能在中间失败**,所以三段写在同一个 try 里。
        // 此前只有最后那段 saveStore() 有 try —— 而 saveSlots()/saveRoutes() 是裸调,
        // 它们抛错时 store/current/slotMap/routes **四处内存已经全改完**,函数却直接冒泡到
        // 最外层那个 `send(e.statusCode || 500, { error: e.message })`,回一句裸的 `simulated`。
        // 实测(探针,让 slots.json 的原子替换抛 EIO):HTTP 500 `{"error":"simulated"}`,
        // 内存里渠道 1→0、槽位已摘掉、current 已置空,而盘上 providers.json 原封不动 ——
        // 重启后渠道回来、槽位却没了。这与上面注释里描述的那条老缺陷是同一形状,只是触发点
        // 从"最后一落盘"前移到了"第一落盘"。
        try {
        if (slotChanged) saveSlots();
        // 引用该渠道的路由也要一并解开。以前只清槽位和 current,规则里留着已删渠道的 id:
        // 控制台照旧显示"已绑定",请求打上去却得到 503「没有匹配的路由,或路由未绑定渠道」——
        // 报错说没绑定、界面说有绑定,用户只能自己一个个去翻规则找僵尸引用。
        // 单选目标直接清空;池里的引用逐个摘掉(池空则该规则等同未绑定)。
        for (const rule of [...(routes.rules || []), routes.default]) {
          if (!rule) continue;
          // 保留失效的专用 Key 绑定供修复，命中时明确拒绝而非退回其他账号。
          if (compactLib.hasKeyPin(rule)) continue;
          if (rule.provider === prov.id) { rule.provider = ''; routeChanged = true; }
          if (Array.isArray(rule.pool)) {
            const kept = rule.pool.filter(m => (typeof m === 'string' ? m : m && m.provider) !== prov.id);
            if (kept.length !== rule.pool.length) { rule.pool = kept; routeChanged = true; }
          }
        }
        if (routeChanged) saveRoutes();
        saveStore();
        } catch (e) {
          // 三处一起回滚(包括把槽位与路由重新落盘)。回滚本身若也失败,就只能如实报出去:
          // 那时盘上是不一致的,不能回一句"删除失败"让人以为什么都没变。
          //
          // 回滚里那两次落盘**要不要做**只看 slotChanged/routeChanged,不看"失败在哪一步":
          // 盘上可能已经被前两步写过(比如 saveRoutes 抛错时 slots.json 已经落了新的),
          // 所以只要这一轮改过就得写回旧值。多写一次的代价是零(写的是原内容)。
          store[app] = snapshot.providers;
          current = { ...current, ...snapshot.current };
          slotMap = snapshot.slotMap;
          routes = snapshot.routes;
          // 两份文件独立恢复,一处失败不能阻止另一处恢复。
          const rollbackErrors = [];
          for (const [changed, file, save] of [
            [slotChanged, 'slots.json', saveSlots],
            [routeChanged, 'routes.json', saveRoutes],
          ]) {
            if (!changed) continue;
            try { save(); } catch (rb) { rollbackErrors.push(`${file}: ${rb.message}`); }
          }
          if (rollbackErrors.length) {
            return sendErr(500, `删除渠道失败: ${e.message};回滚也失败: ${rollbackErrors.join('; ')} —— 盘上已不一致,请检查上述文件`);
          }
          return sendErr(500, '删除渠道失败: ' + e.message);
        }
        return sendStoreOk();
      }
    }
    // ---- 连通性测试
    m = p.match(/^\/api\/providers\/([^/]+)\/test$/);
    if (req.method === 'POST' && m) {
      const prov = findProvider(m[1]);
      if (!prov) return sendErr(404, '渠道不存在');
      const started = Date.now();
      const result = await testProvider(prov);
      return send(200, { ...result, ms: Date.now() - started });
    }
    // ---- 切换客户端配置(cc-switch 核心动作)
    m = p.match(/^\/api\/switch\/([^/]+)$/);
    if (req.method === 'POST' && m) {
      const prov = findProvider(m[1]);
      if (!prov) return sendErr(404, '渠道不存在');
      const b = await readObject();
      const group = providerApp(prov.id);
      if (b.app !== undefined && !['claude', 'codex', 'zcode'].includes(b.app)) return sendErr(400, '未知客户端 app');
      const app = b.app === undefined ? group : b.app;
      if (app !== 'zcode' && app !== group) return sendErr(400, '客户端与渠道协议组不兼容');
      if (!prov.api_key) return sendErr(400, '渠道未配置 API Key,无法切换');
      // ⚠ 顺序是语义:先落盘渠道库,成功了再改客户端 —— 与下面那条注释反过来做过的代价,
      // 实测是"接口回 500、而用户的 ~/.claude/settings.json 已经被指向本机代理"。
      // 那时他以为没切成,重启后从盘上读回的 current 还是旧的,两边不会自己收敛。
      // 所以走同一条编排(见 applyClientSwitch),别在这里再写一遍先后顺序。
      let warnings;
      try { ({ warnings } = applyClientSwitch(app, () => {
        if (app === 'zcode') switchZcode(prov);
        else if (app === 'claude') return switchClaude(prov);
        else return switchCodex(prov);
      }, prov.id)); }
      catch (e) { return send(e.statusCode || 500, { error: clientSwitchMessage(app, e) }); }
      // 备份池轮换如实带出去(见 backupWithWatch):池满时最老那份在本次写入过程中已被清出,
      // 只进 console.warn 的话,点按钮的人当场看不见,事后也不会想起去看日志。
      return send(200, { ok: true, app, live: liveState()[app], ...(warnings && warnings.length ? { warnings } : {}) });
    }

    // ---- 路由模式:把客户端整体指向本机代理(此后流量按路由规则分发)
    //   body.slots = true(Claude)时同时按槽位表写入/清理槽位 env(子代理各走各的上游)
    m = p.match(/^\/api\/router\/([^/]+)$/);
    if (req.method === 'POST' && m) {
      const app = m[1];
      if (!['claude', 'codex', 'zcode'].includes(app)) return sendErr(400, '未知客户端 app');
      const b = await readObject();
      if (b.app !== undefined && b.app !== app) return sendErr(400, 'app 与路径不一致');
      if (b.slots !== undefined && typeof b.slots !== 'boolean') return sendErr(400, 'slots 必须是布尔值');
      if (app === 'codex' && !store.codex.length) return sendErr(400, '还没有 Codex 组渠道,先添加渠道再切路由模式');
      if (app === 'claude' && !store.claude.length) return sendErr(400, '还没有 Claude 组渠道,先添加渠道再切路由模式');
      // Codex 的 model 是 TOML 顶层 model,mixrouter 只换 model_provider。渠道模型名为空时
      // 写出来就是 `model = ""`,Codex 拿这个空模型名去请求必然失败,而接口回的是 200
      // (渠道创建时的 model 必填校验管不到 PUT 改空,也管不到这里)。
      if (app === 'codex' && store.codex.every(p => !String(p.model || '').trim()))
        return sendErr(400, 'Codex 组渠道都没有填模型名,先补上模型名再切路由模式(否则会写出空 model)');
      let warnings;
      try { ({ warnings } = applyClientSwitch(app, () => switchRouter(app, b) || {}, ROUTER_ID)); }
      catch (e) { return send(e.statusCode || 500, { error: clientSwitchMessage(app, e) }); }
      return send(200, { ok: true, app, live: liveState()[app], ...(warnings && warnings.length ? { warnings } : {}), ...(app === 'claude' && b.slots ? { slots: slotsPublic().claude } : {}) });
    }

    // ---- 会话:列表 / 手动改绑(把某个对话钉到指定渠道)/ 解绑
    if (req.method === 'GET' && p === '/api/sessions') {
      return send(200, { sessions: sessionList() });
    }
    if (req.method === 'DELETE' && p === '/api/sessions') {
      try { mutateSessions(() => sess.sessions.clear()); }
      catch (e) { return sendErr(e.statusCode || 500, e.message); }
      return send(200, { ok: true, cleared: true });
    }
    let ms = p.match(/^\/api\/sessions\/([^/]+)\/routing$/);
    if (ms && (req.method === 'GET' || req.method === 'PUT')) {
      let key;
      try { key = decodeURIComponent(ms[1]); }
      catch { return sendErr(400, '会话键编码无效'); }
      const b = req.method === 'PUT' ? await readObject() : null;
      // 读完请求体后再取现值，避免慢请求用旧快照覆盖刚保存的配置。
      const s = sessionRecord(key);
      if (!s) return sendErr(404, '会话不存在(可能已过期)');
      const routing = sessionConfig.routingOf(s);
      const revision = sessionConfig.routingRevision(routing);
      if (!b) return send(200, { routing, revision });
      if (typeof b.expected_revision !== 'string') return sendErr(400, 'expected_revision 必须是字符串');
      if (b.expected_revision !== revision) return sendErr(409, '会话配置已变化，请重新载入后再保存');
      if (Object.keys(b).some(k => !['routing', 'expected_revision'].includes(k)))
        return sendErr(400, '会话配置请求包含未知字段');
      const nextRouting = sessionConfig.normalizeRouting(b.routing, s.app || 'claude', storeOf(s.app || 'claude'));
      const next = { ...s, routing: nextRouting };
      sess.assertRoutingCapacity(key, nextRouting);
      try { mutateSessions(() => sess.sessions.set(key, next)); }
      catch (e) { return sendErr(e.statusCode || 500, e.message); }
      return send(200, { ok: true, routing: nextRouting, revision: sessionConfig.routingRevision(nextRouting) });
    }
    ms = p.match(/^\/api\/sessions\/([^/]+)\/pin$/);
    if (req.method === 'POST' && ms) {
      const key = decodeURIComponent(ms[1]);
      const b = await readObject();
      const s = sess.sessions.get(key);
      if (!s) return sendErr(404, '会话不存在(可能已过期)');
      const id = String(b.provider || '');
      if (id) {
        const group = storeOf(s.app || 'claude');
        const prov = group.find(x => x.id === id);
        if (!prov) return sendErr(404, `渠道不存在(该对话属于 ${s.app === 'codex' ? 'Codex' : 'Claude'} 组,只能绑本组渠道)`);
        if (prov.enabled === false) return sendErr(400, `渠道 "${prov.name}" 已停用,不能绑定`);
      }
      // 改与落盘一起做(见 mutateSessions):落盘失败时这次钉定要整体退回,
      // 不能让接口回 500 而内存里已经钉好了。
      //
      // ⚠ 改的必须是**副本**再整条换回去,不能原地改 `s`:
      // mutateSessions 回滚的是"绑定表里每一条的引用",原地改的话回滚后那条还是被改过的对象。
      // 会话记录里那些字段(app/providerId/model/pinned/lastUsed)都是标量,
      // 浅拷贝一份就够,不需要深拷贝。
      try {
        mutateSessions(() => {
          const next = { ...s };
          if (id) {
            next.providerId = id;
            next.pinned = true;
            if (b.model !== undefined) next.model = String(b.model || '');
            delete sess.cooldowns[id]; // 手动指定即视为"这个渠道我要用",清掉冷却
          } else {
            next.pinned = false; // 置空 = 解除钉定,下次请求重新按策略分配
            next.providerId = '';
          }
          sess.sessions.set(key, next);
        });
      }
      catch (e) { return sendErr(e.statusCode || 500, e.message); }
      return send(200, { ok: true, session: sessionList().find(x => x.key === key) || null });
    }
    ms = p.match(/^\/api\/sessions\/([^/]+)$/);
    if (req.method === 'DELETE' && ms) {
      const key = decodeURIComponent(ms[1]);
      if (!sess.sessions.has(key)) return sendErr(404, '会话不存在(可能已过期)');
      try { mutateSessions(() => sess.sessions.delete(key)); }
      catch (e) { return sendErr(e.statusCode || 500, e.message); }
      return send(200, { ok: true });
    }

    // ---- 压缩窗口：只修改明确选定的磁盘配置层，不热改活会话。
    if (req.method === 'GET' && p === '/api/compact/window') {
      const q = url.searchParams;
      return send(200, { window: compactWindow.get({ scope: q.get('scope') || 'global', project: q.get('project') || '' }) });
    }
    if (req.method === 'POST' && p === '/api/compact/window') {
      return send(200, { ok: true, ...compactWindow.set(await readObject()) });
    }
    // 压缩规则身份来自 when.body，改名不影响选择。
    if (req.method === 'GET' && p === '/api/compact') {
      return send(200, { compact: compactLib.compactPublic(routes, store.claude) });
    }
    if (req.method === 'POST' && p === '/api/compact') {
      const next = compactLib.selectCompact(routes, store.claude, await readObject());
      saveRoutes(next);
      routes = next; sess.resetPools();
      return send(200, { ok: true, compact: compactLib.compactPublic(routes, store.claude), routes });
    }

    // ---- 路由
    if (req.method === 'PUT' && p === '/api/routes') {
      const b = await readObject();
      compactLib.checkRevision(routes, b.expected_revision);
      if (!Array.isArray(b.rules)) return sendErr(400, 'rules 必须是数组');
      if ([...b.rules, b.default || {}].some(r => r && r.app !== undefined && !['', 'claude', 'codex'].includes(r.app)))
        return sendErr(400, '路由 app 必须是 claude、codex 或留空，ZCode 复用协议组');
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
          return sendErr(400, `${label} 的${g.map(x => x.where).join('、')}指向不存在的渠道 ${g.map(x => x.id).join('、')}；请重新选择目标渠道，或先删掉该规则`);
        // 声明了 app 却绑了另一组的渠道:poolMembers 只在本组里找,找不到就当没目标,
        // 规则会静默失效成"未绑定渠道"。没声明 app 的规则允许只服务另一组(另一组会跳过它),
        // 所以只拦"规则自己声明的那一组里,一个能用的目标都没有"这一种。
        if (r.app && r.provider) {
          const owner = providerApp(r.provider);
          if (owner && owner !== r.app)
            return sendErr(400, `${label} 声明属于 ${r.app === 'claude' ? 'Claude' : 'Codex'} 组，目标渠道却属于 ${owner === 'claude' ? 'Claude' : 'Codex'} 组；两者必须一致`);
        }
      }
      // 先落盘、成功了再提交到内存。以前是 `routes = next; saveRoutes();` —— 落盘失败时
      // 接口回 500,而内存里已经是新规则,转发读的正是内存。于是"保存失败"的弹窗下面,
      // 新规则**已经生效**了;重启之后盘上还是旧的,又"改回来"。实测(探针,让原子替换抛 EIO):
      // HTTP 500,盘上 r1.match 仍 ORIGINAL,内存里已经是 CHANGED。
      try { saveRoutes(next); }
      catch (e) { return sendErr(500, '写入路由规则失败: ' + e.message); }
      routes = next;
      sess.resetPools(); // 规则变了,轮转游标作废
      return send(200, { ok: true, routes_revision: compactLib.routeRevision(routes) });
    }

    if (req.method === 'POST' && p === '/api/claude/split') {
      // 这一条会改写用户的 `~/.claude/settings.json`,所以失败必须回一个**带原因的 4xx/5xx**,
      // 不能让它冒泡到最外层那个 `catch (e) { send(e.statusCode || 500, {error: e.message}) }`
      // ——那条路只回一句裸的 e.message(实测是 `{"error":"simulated"}`),用户看不出是哪一步
      // 没成,更看不出"客户端配置有没有被改"。手工构造的 Error 各自带 statusCode 与说明。
      try { return send(200, configureClaudeSplit(await readObject())); }
      catch (e) { return sendErr(e.statusCode || 500, e.message); }
    }

    // ---- 子代理槽位:查 / 改(值 null = 删除该槽;按组部分更新)
    if (req.method === 'GET' && p === '/api/slots') {
      return send(200, { slots: slotsPublic() });
    }
    if (req.method === 'PUT' && p === '/api/slots') {
      const b = await readObject();
      const err = validateSlotPut(b);
      if (err) return sendErr(400, err);
      // 与 PUT /api/routes 同一个道理:先在**副本**上改完、落盘成功了再提交到内存。
      // 以前是边改 `slotMap` 边校验、最后 `saveSlots()`,落盘失败时接口回 500 而内存已经改了
      // —— 而槽位解析读的正是内存(实测:HTTP 500,内存 subagent.model 已是 CHANGED,
      // 盘上还是 ORIGINAL;重启后又变回去)。
      // 克隆而不是浅拷贝:下面要改的是 `next[app][name]` 这些嵌套对象,共享引用就白改了。
      const prev = slotMap;
      const next = structuredClone(slotMap);
      for (const app of ['claude', 'codex']) {
        const patch = b[app];
        if (!zcodeConfig.isObject(patch)) continue;
        for (const [name, val] of Object.entries(patch)) {
          if (val === null) { delete next[app][name]; continue; }
          if (app === 'claude') {
            // dropTools 是**部分更新**:这一轮没带就保留已有值。写成无条件赋值会把用户
            // 在控制台改 provider/model 时的剥离规则一起抹掉——剥离静默失效,主链又拿到 Bash。
            const before = next[app][name] || {};
            // 局部变量刻意**不叫** `entry`:test/log-wiring 与 test/request-log 各有一条
            // 源码级扫描(它们不剥注释),把源码里任何"entry 点某字段 后跟赋值号"的形状
            // 当作日志条目的字段写入去和白名单比对 —— 这个变量叫 entry 会被当成越界字段。
            // (所以本段注释也不写那个形状出来,免得自己变成一条假字段。)
            const slot = { provider: val.provider, model: String(val.model || '').trim() };
            const drop = val.dropTools === undefined ? before.dropTools
              : (val.dropTools || []).map(x => String(x).trim()).filter(Boolean);
            if (drop && drop.length) slot.dropTools = drop;
            // pool / strategy 同样是部分更新语义:没带就保留,带了 [] 就清空。
            // 写成无条件赋值会把已配好的备池抹掉——用户以为备池还在,打上去 402 才发现没了。
            const pool = val.pool === undefined ? before.pool : (val.pool || []);
            if (Array.isArray(pool) && pool.length) {
              slot.pool = pool.map(x => (typeof x === 'string' ? { provider: x } : { ...x }));
            }
            const strat = val.strategy === undefined ? before.strategy : val.strategy;
            if (strat && slot.pool) slot.strategy = strat;
            next[app][name] = slot;
          } else {
            next[app][name] = { provider: val.provider };
          }
        }
      }
      slotMap = next;
      try { saveSlots(); }
      catch (e) { slotMap = prev; return sendErr(500, '写入槽位失败: ' + e.message); }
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
    sendErr(404, 'not found');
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
  // 长驻进程兜底:单次请求内的意外异常只记日志,不退出
  process.on('uncaughtException', e => console.error(`[uncaught] ${new Date().toISOString()} ${e.stack || e}`));
  process.on('unhandledRejection', e => console.error(`[unhandled] ${new Date().toISOString()} ${e && (e.stack || e.message) || e}`));
  // 监听、排空、收尾落盘都交给 lib/server/lifecycle.js。它 require 零副作用,不注册 signal、
  // 不决定退出码、不调 process.exit —— 那些仍然留在下面这块 main 里。
  // ⚠ 这是**改关停语义**,不是把上面那几行搬个家:
  //   现役:收到 SIGTERM → 同步落盘四个目标 → process.exit(0),**不排空**,
  //         两个 server 上在途的响应直接被连接 reset 掉;
  //   现在:停收新连接 → 排空在途响应(周期扫空闲连接)→ 落盘 → exit(0)。
  //   能这么改而不把「停止」变成「重启」,全靠下面 drainTimeoutMs 那个推算。
  const { createLifecycle } = require('./lib/server/lifecycle');
  const lifecycle = createLifecycle({
    host: HOST, proxyPort: PROXY_PORT, uiPort: UI_PORT,
    altPorts: altPorts(PROXY_PORT, UI_PORT),
    proxyHandler, apiHandler,
    // ⚠ 这一行是整套接线唯一「差一点就出事」的地方:别删、别改大、别交给默认值。
    // 排空最多能拖多久,由**关停方的耐心**决定,不是由这里定。两条耐心:
    //   - mixctl 的 stop():process.kill(pid,'SIGTERM') 之后每 200ms 轮询 alive(pid),
    //     Date.now()-t0 > 4000 就 process.kill(pid,'SIGKILL');
    //   - launchd 的 KeepAlive.SuccessfulExit=false 只认 exit 0 是「正常停止」,
    //     被信号打死 = 非正常退出 = **立刻重新拉起**。
    // 两条合起来:排空+落盘一旦越过 4000ms,进程会在收尾落盘跑完之前被 SIGKILL,
    // 于是「停止」退化成「丢状态 + 被拉起重启」。lifecycle 的默认值是 15000,
    // 照默认接上去正好落进这条路径。
    // 取 2000:2000(排空上限)+ MIN_FLUSH_BUDGET_MS 1000(lifecycle 的落盘预算下限,
    // 排空之后 flush 至少要留这么多,否则排空吃光预算、flush 被瞬间判超时)
    // = 3000 < 4000,余下约 1000ms 留给进程启动、信号投递与调度抖动。
    drainTimeoutMs: 2000,
    // 契约来自 lifecycle 的 runFlush:**返回按目标分列的对象**,每项 {ok:true} 或
    // {ok:false,error};返回非对象记 _overall 失败;**抛错则整体失败且后面的目标不再跑**。
    // 所以四个目标各自 try/catch —— 这是对现役那句
    //   try { saveStore(); saveRoutes(); saveSlots(); flushSessions(); } catch {}
    // 的净改进:现役第一个抛异常,后面三个全部跳过,而且没人知道跳过了。分目标返回之后,
    // 「哪个没落成」是 stop() 结果里的一个字段(flushResult/flushError),不再是悄无声息。
    // 四个目标都是同步的(saveJson 是 lib/atomic-write 的同步原子写,sess.flush() 同步刷盘),
    // 直接返回普通对象即可,不需要是 async 函数。
    onFlush: () => {
      const goals = [['store', saveStore], ['routes', saveRoutes], ['slots', saveSlots], ['sessions', flushSessions]];
      const result = {};
      for (const [goal, fn] of goals) {
        try { fn(); result[goal] = { ok: true }; }         // 单个目标抛错不带走在它后面的目标
        catch (e) { result[goal] = { ok: false, error: (e && e.message) || String(e) }; }
      }
      return result;
    },
    // 沿用现役那两行 console.error 的风格,不新造一套日志格式
    onWarning: (code, message) => console.error(`[lifecycle] ${code} ${message}`),
  });
  lifecycle.start().then(rep => {
    // 端口从**实际绑定结果**取,不再打配置常量:PROXY_PORT/UI_PORT 设成 0 时,
    // 原先的横幅与 /api/state 会一起自报 0,拿不到内核真正分配的口。
    console.log(`[mixrouter v${VERSION}] 代理 :${rep.proxy.port}(Claude /v1/messages · Codex /v1/responses)  控制台 http://${HOST}:${rep.ui.port}  渠道 claude ${store.claude.length} / codex ${store.codex.length}`);
    reportGhostRoutes();
    // 兼容监听:best-effort。拿不到的口 lifecycle 已经按同样的措辞 warn 过,
    // 这里只补报拿到的那些(与现役一行一条的格式一致)。
    for (const entry of rep.alt) console.log(`  兼容监听 :${entry.port}(旧客户端指向的端口,同一份状态)`);
    // 运行期日志清理:启动即清一次(处理停机期间攒下的旧日志),之后每 RETENTION_SWEEP_EVERY_MS 清一次。
    // 清理由 lib/log-retention.js 执行,带锁可与 `mixctl gc` 并发;本调用只在进程启动时生效一次。
    startLogRetention();
  }).catch(e => {
    console.error(`启动失败: ${e.message}(端口 ${PROXY_PORT}/${UI_PORT} 是否被占用?)`);
    process.exit(1);
  });
  // 优雅退出:先停收新连接、排空在途响应,再落盘,最后以 0 退出。launchd 的
  // KeepAlive.SuccessfulExit=false 靠这个区分「mixctl stop / launchctl kickstart -k 的正常停止」
  // 与「真崩了」,前者不会被立刻重新拉起 —— 而这套区分成立的前提,是整条路径不越过
  // mixctl 的 4000ms 强杀线(推算见上面 drainTimeoutMs),否则进程被信号打死 = 非 0 退出
  // = 反而被 launchd 立刻拉起来。
  // 关停时把两条出站连接池也放掉:直连与隧道的 agent 都持有 keep-alive socket,
  // 它们已经 unref(不会挡退出),但显式销毁能让对端立刻看到 FIN,而不是等空闲超时。
  // 必须在 lifecycle.stop() **之后**:排空阶段还在用这些连接转发在途响应,提前销毁会把它们掐断。
  for (const sig of ['SIGTERM', 'SIGINT'])
    process.on(sig, () => { lifecycle.stop().then(() => { destroyAgents(); process.exit(0); }); });
}

// 供测试与脚本复用;store/routes/current 经 _state 存取以保持闭包绑定
module.exports = {
  VERSION, proxyHandler, apiHandler, listen,
  // 新增只读诊断导出;resolveRoute 与真实请求的选择入口保持不变。
  explainRoute,
  // 运行期日志清理:一次性入口(给 `mixctl gc` 复用)与调度器(测试用临时 MIXR_DATA_DIR 注入)
  sweepLogsNow, startLogRetention, LOG_RETAIN_DAYS, RETENTION_SWEEP_EVERY_MS,
  resolveRoute, applyModel, safeHeader, extractUsage, maskKey, tomlStr, validBaseUrl,
  switchClaude, switchCodex, switchClaudeRouter, switchCodexRouter, switchRouter,
  switchZcode, switchZcodeRouter, zcodeSpec, zcodeRouterSpec, liveZcodeState, joinUpstreamPath,
  liveState, testProvider, codexTopLevel, writeCodexConfig, updateCodexConfig,
  // v3 会话分发
  sessionIdentity, sessionLabel, parseSessionId, matchWhen, normalizeRule, poolMembers, ruleBelongsToApp, bodyRouteText,
  ghostRefs, reportGhostRoutes,
  sessionList, buildUpstreamHeaders, clientToken, strategyOf, applyLabel,
  // v3.1 OpenAI 端点(Codex 组)
  ENDPOINTS, classifyProxyRequest, wireOf, upstreamPathOf, modelList, buildOpenAiHeaders,
  codexHeaderSessionId, codexBodySessionId, codexFirstUserText, codexUserTexts, extractUsageOpenAI, extractUsageFor,
  responsesToChat, chatJsonToResponses, streamChatAsResponses, chatToolChoice,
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
