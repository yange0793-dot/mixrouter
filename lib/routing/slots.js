'use strict';
// 子代理槽位(v3.2):常量表、别名、解析、写入校验、公开视图。
//
// **本模块无状态**:槽位表(slotMap)由调用方持有、作为参数传入;本模块不读盘、不写盘、
// 不 require 服务。落盘(saveSlots)、失败即回滚(configureClaudeSplit 的 previous/catch)、
// 以及渠道删除时的槽位清理,全部留在 mixrouter.js —— 那些是**编排与事务边界**,不是槽位形状的逻辑。
//
// 为什么槽位表不搬进来:它在单体内是**跨全文件的共享可变单例**,读点/写点多数在本模块职责之外
// (转发路径读 dropTools、渠道删除清理、PUT /api/slots、switchClaudeRouter 写客户端 env),
// 且 `_state.slotMap` 被测试按"整份替换"与"就地改"两种语义引用。
// 把状态搬进来就要连带改这些,而它们都不是"槽位解析"本身;无状态传参则一处都不用动。
//
// 那两句话的**当前读数**(2026-09-20 接线时自己重数,非沿用抽取时的旧数字):
//   `_state.slotMap` 共 32 处 / 7 个测试文件(claude-split、proxy、routing-diagnostics-evidence、
//   routing-preview-api、slots、tool-filter、wire-responses);其中赋值型 22 处(整份替换),
//   非赋值型 10 处(读或就地改),两种语义都确实存在。
//   注:更早的版本这里写的是"26 处 / 5 个文件"——那是抽取当时的口径,已经过期。
//   口径提醒:`\bslotMap\b` 的**宽口径**是 38 处 / 9 文件(多出的 test/slots-module.test.js 是本地
//   形参名、本文件的注释;test/routing-modules.test.js 是同一实现断言的注释),与本段说的
//   "`_state.slotMap` 引用数"不是一回事,别混着引。
//
// 依赖只有三个**纯读访问器**,由 createSlotTable 注入;
// zcodeConfig 是叶子模块(require 时不读盘、不起服务),按同层 lib 的既有风格直接 require。

const zcodeConfig = require('../zcode-config');

// Claude 组固定六个槽(别名 mixr-<槽名> 写进客户端 env);Codex 组槽名自拟。
const CLAUDE_SLOTS = ['main', 'opus', 'sonnet', 'fable', 'haiku', 'subagent'];
const CLAUDE_SLOT_ENV = {
  main: 'ANTHROPIC_MODEL',
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  subagent: 'CLAUDE_CODE_SUBAGENT_MODEL',
};
// 渠道级模型映射(cc-switch 同款):直连「切换」时写入对应 env,值可带 [1M] 能力声明
const CLAUDE_SLOT_KEYS = ['opus', 'sonnet', 'fable', 'haiku', 'subagent'];
const CODEX_SLOT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;

// 注意:app 形参当前未被读取(别名不含组名)。**保留不改**:调用点在本模块之外有 6 处,
// 改签名要连带改 mixrouter.js,而那一侧正由别的写者持有;留作后续单独清理。
const slotAlias = (app, name) => 'mixr-' + name;

// 渠道级 slots 归一化(渠道 CRUD 路径用,不属于槽位表解析)。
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

// slots.json 的**内容**归一化(纯转换)。读盘由调用方做,故这里收已解析的 JSON。
// 返回 {claude, codex} 两个对象,缺字段一律回落空对象。
const normalizeSlotsFile = raw => ({
  claude: (raw && typeof raw.claude === 'object' && raw.claude) || {},
  codex: (raw && typeof raw.codex === 'object' && raw.codex) || {},
});

// deps(全部纯读,不写任何状态):
//   storeOf(app)   → 该组渠道数组
//   findProvider(id) → 渠道或 null
//   providerApp(id)  → 'claude' / 'codex' / null
function createSlotTable(deps) {
  const { storeOf, findProvider, providerApp } = deps;

  // 请求模型名 → 命中的槽位。返回 null 表示不是槽位别名,继续走普通规则。
  // model 落点:Claude 槽用绑定时选的模型(空串回退渠道第一个);Codex 渠道自带模型名。
  function resolveSlot(slotMap, app, modelIn) {
    const m = String(modelIn || '').trim().toLowerCase();
    if (!m.startsWith('mixr-')) return null;
    const reg = (slotMap || {})[app] || {};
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
  // 注意:本函数**不读槽位表**,只校验入参形状与渠道引用。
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

  // 由 body 算出「主槽 + 子代理」的槽位补丁。纯函数:只读槽位表与渠道表,不写任何状态。
  // 落盘与客户端切换由调用方(configureClaudeSplit)编排。
  function claudeSplitPatch(slotMap, body) {
    const bad = message => { throw Object.assign(new Error(message), { statusCode: 400 }); };
    const target = (value, label) => {
      if (!zcodeConfig.isObject(value) || typeof value.provider !== 'string' ||
          typeof value.model !== 'string' || !value.model.trim()) bad(`${label} 必须指定 provider 和 model`);
      const provider = storeOf('claude').find(p => p.id === value.provider);
      if (!provider || provider.enabled === false) bad(`${label} 必须选择已启用的 Claude 组渠道`);
      return { provider: provider.id, model: value.model.trim() };
    };
    if (body.apply !== undefined && typeof body.apply !== 'boolean') bad('apply 必须是布尔值');
    const subagent = target(body.subagent, '子代理');
    if (body.main === undefined) {
      // 刻意与原实现逐字一致:**不**给 slotMap.claude 加 `|| {}` 兜底。
      // 加了会让"缺 claude 键"时从 TypeError 变成 400,而那是一次行为变更(搬迁等价性
      // 实测会红:982 checks 里出 1 条 mismatch)。生产上 slotMap 恒由 loadSlots() 构造、
      // 保证 claude 是对象,故该兜底不可达;真要加固应另起一批并配自己的断言,不混在纯搬迁里。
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

  // 控制台用:槽位一览(带渠道名/落点模型/停用状态;不含密钥)
  function slotsPublic(slotMap) {
    const map = slotMap || {};
    const entry = (app, name) => {
      const s = (map[app] || {})[name];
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
      codex: Object.keys(map.codex || {}).filter(n => map.codex[n]).map(n => entry('codex', n)),
    };
  }

  return { resolveSlot, validateSlotPut, claudeSplitPatch, slotsPublic };
}

module.exports = {
  CLAUDE_SLOTS, CLAUDE_SLOT_ENV, CLAUDE_SLOT_KEYS, CODEX_SLOT_NAME_RE,
  slotAlias, normalizeChannelSlots, normalizeSlotsFile, createSlotTable,
};
