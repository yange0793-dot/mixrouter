'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const source = require('./console-source').consoleSource();
const { runConsole } = require('./console-source');

// 两把真 Key 值只用于"绝不出现在界面/请求里"的反向断言。
const SECRET_ONE = 'sk-secret-account-one-should-never-leak';
const SECRET_TWO = 'sk-secret-account-two-should-never-leak';

function fixture() {
  return {
    version: 'test', proxy_port: 8787, ui_port: 8788, uptime_s: 125,
    stats: { reqs: 12, inTok: 100, outTok: 40 },
    providers: {
      claude: [
        { id: 'a1', name: 'Alpha', base_url: 'https://anthropic.example', models: ['claude-special', 'claude-alt'], slots: {}, enabled: true, key_masked: '***',
          keys: [{ id: 'k1', label: 'Account One', enabled: true, key: SECRET_ONE }, { id: 'k2', label: 'Account Two', enabled: true, key: SECRET_TWO }], active_key: 'k1' },
        { id: 'a2', name: 'Disabled Co', base_url: 'https://old.example', models: ['claude-old'], enabled: false,
          keys: [{ id: 'k3', label: 'Third', enabled: true, key: 'sk-secret-three' }], active_key: 'k3' },
        { id: 'a3', name: 'Ghost Host', base_url: 'https://ghost.example', models: ['claude-ghost'], enabled: true,
          keys: [{ id: 'k4', label: 'Fourth', enabled: false, key: 'sk-secret-four' }], active_key: 'k4' },
      ],
      codex: [
        { id: 'o1', name: 'Beta', base_url: 'https://openai.example/v1', model: 'gpt-test', wire_api: 'responses', enabled: true, keys: [] },
      ],
    },
    current: { claude: 'a1', codex: 'o1' },
    live: {
      claude: { base_url: 'https://anthropic.example', model: 'claude-special', match: true, router: true },
      codex: { base_url: '', match: true, router: false },
    },
    router: { id: '@router', url: 'http://127.0.0.1:8787', claude_base: 'http://127.0.0.1:8787', codex_base: 'http://127.0.0.1:8787/v1' },
    slots: {
      claude: ['main', 'opus', 'sonnet', 'haiku', 'subagent'].map(name => ({
        name, alias: 'mixr-' + name,
        env: { main: 'ANTHROPIC_MODEL', subagent: 'CLAUDE_CODE_SUBAGENT_MODEL' }[name] || 'ANTHROPIC_DEFAULT_' + name.toUpperCase() + '_MODEL',
        provider: '', provider_name: '', enabled: true, model: '',
      })),
      codex: [{ name: 'worker', alias: 'mixr-worker', provider: '', provider_name: '', enabled: true, model: '' }],
    },
    sessions: [


      { key: 'sess-full-key-alpha0000000000000001', short: 'alpha001', app: 'claude', kind: 'header', label: '修复登录跳转',
        provider: 'a1', provider_name: 'Alpha', model: 'claude-special', rule: 'r1', reqs: 3, inTok: 10, outTok: 5, lastUsed: 1700000000000, cooldown: false,



        actual: { provider: 'a1', provider_name: 'Alpha', model: 'claude-special', rule: 'r1', slot: 'main', sticky: true, status: 200, in: 12, out: 30, ms: 810, ts: 1700000009000 },
        actual_source: 'request', actual_text: 'Alpha',
      },
      { key: 'sess-full-key-beta00000000000000002', short: 'beta002', app: 'codex', kind: 'metadata', label: '',
        provider: 'o1', provider_name: 'Beta', model: 'gpt-test', rule: '', reqs: 1, inTok: 1, outTok: 1, lastUsed: 1700000000001, cooldown: false,



        actual: null, actual_source: 'none', actual_text: '暂无',
      },
    ],
    cooldowns: [],
  };
}

async function harness(data = fixture()) {
  const elements = new Map();
  const listeners = new Map();
  let document;
  class Element {
    constructor(id = '', tag = 'div') {
      this.id = id; this.tagName = tag.toUpperCase(); this.style = {}; this.dataset = {};
      this.attributes = {}; this.value = ''; this.checked = false; this.disabled = false;
      this.hidden = false; this.inert = false; this.isConnected = true; this.children = [];
      this.parentElement = null; this.events = {}; this.htmlWrites = 0; this.textContent = '';
      const classes = new Set();
      this.classList = {
        add: (...xs) => xs.forEach(x => classes.add(x)),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        contains: x => classes.has(x),
        toggle: (x, force) => { const on = force ?? !classes.has(x); if (on) classes.add(x); else classes.delete(x); return on; },
      };
    }
    set innerHTML(value) {
      this._html = value; this.htmlWrites++;
      for (const match of value.matchAll(/<(input|select|button|div|label)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
        const el = new Element(match[2], match[1]); el.parentElement = this; elements.set(el.id, el);
        el.value = match[0].match(/\bvalue="([^"]*)"/)?.[1] || '';
        el.disabled = /\bdisabled\b/.test(match[0]);
      }
    }
    get innerHTML() { return this._html || ''; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    removeAttribute(name) { delete this.attributes[name]; }
    getAttribute(name) { return this.attributes[name]; }
    addEventListener(name, callback) { (this.events[name] ||= []).push(callback); }
    focus() { document.activeElement = this; }
    contains(el) { return el === this || !!el?.parentElement && this.contains(el.parentElement); }
    matches(selector) { return selector.split(',').some(s => s.trim() === this.tagName.toLowerCase()); }
    getClientRects() { return this.hidden ? [] : [{}]; }
    querySelectorAll(selector) {
      if (selector.includes(':disabled')) return this.children.filter(el => !el.disabled && ['BUTTON', 'INPUT', 'SELECT'].includes(el.tagName));
      if (selector === 'button') return this.children.filter(el => el.tagName === 'BUTTON');
      return [];
    }
    querySelector(selector) { return selector === '.modal' ? this.modal : this.querySelectorAll(selector)[0] || null; }
    reportValidity() { return true; }
    click() { this.onclick?.({ preventDefault() {} }); }
  }
  for (const m of html.matchAll(/<([a-z][\w-]*)\b[^>]*\bid="([^"]+)"[^>]*>/gi)) elements.set(m[2], new Element(m[2], m[1]));
  const get = id => { assert.ok(elements.has(id), 'Unknown DOM id: ' + id); return elements.get(id); };
  const body = new Element('body', 'body');
  const nav = ['providers', 'routes', 'sessions', 'logs'].map(view => { const el = new Element('nav-' + view, 'a'); el.dataset.view = view; return el; });
  const tabs = new Element('tabs');
  document = {
    body, activeElement: body,
    getElementById: id => elements.get(id) || null,
    querySelectorAll: selector => selector === 'nav a' ? nav : [],
    querySelector: selector => selector === '.apptabs' ? tabs : nav.find(el => selector.includes(`data-view="${el.dataset.view}"`)) || null,
    addEventListener: (event, fn) => { (listeners.get(event) || listeners.set(event, []).get(event)).push(fn); },
  };
  for (const [parent, ids] of [['compact-panel', ['compact-provider', 'compact-model', 'compact-model-custom', 'compact-key']],
    ['compact-window-panel', ['window-scope', 'window-project', 'window-value']]]) {
    for (const id of ids) get(id).parentElement = get(parent);
    get(parent).parentElement = get('view-compact');
  }
  for (const [maskId, controls] of [['mask', ['m-name', 'm-base', 'm-key', 'save-provider']], ['confirm-mask', ['confirm-cancel', 'confirm-ok']]]) {
    const mask = get(maskId); mask.modal = new Element(maskId + '-dialog'); mask.modal.parentElement = mask;
    mask.children = controls.map(id => { const el = get(id); el.parentElement = mask; return el; });
  }
  get('provider-filter').value = 'all'; get('logs-auto').checked = true;
  const requests = [];
  let failState = false;
  const windowListeners = new Map(), intervals = new Map();
  let timerId = 0;
  const context = vm.createContext({
    document, window: { addEventListener(name, callback) { (windowListeners.get(name) || windowListeners.set(name, []).get(name)).push(callback); } }, console, URL, URLSearchParams, AbortController, structuredClone,
    setTimeout() { return 1; }, clearTimeout() {},
    setInterval(fn) { const id = ++timerId; intervals.set(id, fn); return id; }, clearInterval(id) { intervals.delete(id); },
    fetch: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : undefined;
      requests.push({ url, method: options.method || 'GET', body });
      const fail = (status, error) => ({ ok: false, status, json: async () => ({ ok: false, error }) });
      if (url === '/api/state') {
        if (failState) throw new Error('simulated disconnect');
        return { ok: true, json: async () => structuredClone(data) };
      }
      if (url === '/api/stats') return { ok: true, json: async () => ({ reqs: 12, ok_rate: 100, inTok: 100, outTok: 40, cache: 0 }) };
      if (url.startsWith('/api/logs')) return { ok: true, json: async () => ({ logs: [] }) };
      if (url === '/api/sessions' && options.method === 'DELETE') { data.sessions = []; return { ok: true, json: async () => ({ ok: true, cleared: true }) }; }
      if (url.startsWith('/api/sessions/') && url.endsWith('/binding') && options.method === 'PUT') {
        const key = decodeURIComponent(url.slice('/api/sessions/'.length, -'/binding'.length));
        const session = data.sessions.find(x => x.key === key);
        if (!session) return { ok: false, status: 404, json: async () => ({ error: '会话不存在' }) };
        session.session_binding = body.binding;
        return { ok: true, json: async () => ({ ok: true, binding: structuredClone(body.binding) }) };
      }
      if (url.startsWith('/api/sessions/') && options.method === 'DELETE') {
        const key = decodeURIComponent(url.slice('/api/sessions/'.length));
        data.sessions = data.sessions.filter(x => x.key !== key);
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: true, json: async () => ({ ok: true, id: 'created-id' }) };
    },
  });
  const run = code => vm.runInContext(code, context);
  runConsole(context);
  await run('refreshTask');
  return {
    data, get, run, requests, document, listeners, windowListeners, tabs, intervals,
    disconnect(value = true) { failState = value; },
    async confirm(code) { const result = run(code); run('finishConfirm(true)'); await result; },
  };
}

function rowOf(h, short) {
  const rows = h.get('sess-body').innerHTML.split('<tr data-session="').slice(1)
    .map(chunk => '<tr data-session="' + chunk);
  const row = rows.find(r => r.startsWith(`<tr data-session="${short}"`));
  assert.ok(row, `会话列表里应当有 ${short} 这一行`);
  return row;
}

test('会话列表的数字与时间走全站格式:计数千分位、tokens 缩写带完整 title、时间点按本地时区', async () => {
  const data = fixture();
  Object.assign(data.sessions[0], { reqs: 12345, inTok: 1234567, outTok: 980, lastUsed: Date.now() });
  data.sessions[1].lastUsed = Date.UTC(2020, 0, 2, 3, 4, 5);
  const h = await harness(data);
  h.run("view = 'sessions'; renderSessions()");
  const auto = rowOf(h, 'alpha001');
  // 计数千分位;tokens 缩写只认 app.js 的 fmtTok(期望值从它取,不在这里写死一种格式),完整数字进 title
  assert.match(auto, /<td class="c-usage"><b>12,345<\/b><span title="输入 1,234,567 \/ 输出 980 tokens">/);
  assert.ok(auto.includes(`>${h.run('fmtTok(1234567)')} / 980</span>`));
  // 当天只给 HH:mm:ss,完整时间放 title
  assert.match(auto, /<td class="c-active" title="\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}">\d{2}:\d{2}:\d{2}<\/td>/);
  // 往年只给日期;年份用同一沙箱的 Date 算,不随运行机器的时区漂
  const old = rowOf(h, 'beta002'), year = h.run('new Date(Date.UTC(2020, 0, 2, 3, 4, 5)).getFullYear()');
  assert.match(old, new RegExp(`<td class="c-active" title="${year}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}">${year}-\\d{2}-\\d{2}</td>`));
  // 没有对话名是未知,显示「—」而不是连字符
  assert.match(old, /<span class="lbl" title="">—<\/span>/);
});

test('诊断表失败分类显示人话标签、原始枚举进 title,没收录的原样显示;转移/翻译是纯文字标签', async () => {
  const h = await harness();
  const logs = [
    { ts: '2026-10-27T10:30:00Z', status: 200, app: 'claude', provider: 'Alpha', model_in: 'm', in: 1, out: 1,
      err: 'upstream stream ended early', err_class: 'stream_aborted', failover: true },
    { ts: '2026-10-27T10:31:00Z', status: 429, app: 'codex', provider: 'Beta', model_in: 'm', in: 0, out: 0,
      err_class: 'rate_limit', wire: 'chat', kind: 'responses' },
    { ts: '2026-10-27T10:32:00Z', status: 502, app: 'claude', provider: 'Alpha', model_in: 'm', in: 0, out: 0, err_class: 'brand_new_class' },
  ];
  h.run(`fetch = async () => ({ ok: true, json: async () => ({ logs: ${JSON.stringify(logs)} }) })`);
  await h.run('loadLogs()');
  const body = h.get('logs-body').innerHTML;
  // 主文案是短标签,原始错误文本退到第二行,两者全文都还在 title 里
  assert.match(body, /<span class="err-label" title="失败分类 stream_aborted">断流<\/span><span class="err-text" title="upstream stream ended early">/);
  assert.match(body, /<span class="err-label" title="失败分类 rate_limit">限流<\/span><\/td>/);
  assert.match(body, /<span class="err-label" title="失败分类 brand_new_class">brand_new_class<\/span>/, '没收录的分类原样显示,不能吞掉');
  assert.doesNotMatch(body, />(stream_aborted|rate_limit)</, '原始枚举不当主文案');
  assert.match(body, /class="cool" title="首选渠道失败,已转移到当前渠道">已转移</);
  assert.match(body, /class="cool" title="responses→chat 协议翻译">协议翻译</);
  assert.doesNotMatch(body, /[↷⇄]/, '兜底字体下会变形的符号不再出现');
});

const logRow = i => ({ ts: new Date(Date.UTC(2026, 10, 6, 1, 0, 0) + i * 1000).toISOString(), status: 200, app: 'claude',
  provider: 'Alpha', model_in: 'm-' + i, in: 1, out: 1 });
async function withLogs(h, logs) {
  h.run(`globalThis.__logs = ${JSON.stringify(logs)}; globalThis.__realFetch2 = fetch;
    fetch = async (url, opt) => url.startsWith('/api/logs') ? { ok: true, json: async () => ({ logs: structuredClone(__logs) }) } : __realFetch2(url, opt)`);
  await h.run('loadLogs()');
}
const logModels = h => [...h.get('logs-body').innerHTML.matchAll(/class="mdl-in" title="([^"]+)"/g)].map(m => m[1]);

test('诊断表按开始时间倒序:ring 按完成顺序返回时也不乱序', async () => {
  const h = await harness();
  // 服务端返回顺序是完成顺序(新完成在前):m-1 开始得早、完成得晚,排在 m-2 前面
  const logs = [logRow(1), logRow(2), logRow(0), { ...logRow(9), ts: 'not-a-date', model_in: 'm-bad' }];
  await withLogs(h, logs);
  assert.deepEqual(logModels(h), ['m-2', 'm-1', 'm-0', 'm-bad'], '按 ts 降序,解析不了的 ts 沉底');
});

test('诊断表默认 50 行,「显示更多」写明还剩多少;轮询不收起,换筛选才回到 50 行', async () => {
  const h = await harness();
  const logs = Array.from({ length: 120 }, (_, i) => logRow(i)).reverse();
  await withLogs(h, logs);
  assert.equal(logModels(h).length, 50);
  assert.match(h.get('logs-body').innerHTML, /onclick="showMoreLogs\(\)">显示更多（还剩 70 条）<\/button><span class="dim">已显示最近 50 \/ 120 条/);
  h.run('showMoreLogs()');
  assert.equal(logModels(h).length, 100);
  assert.match(h.get('logs-body').innerHTML, /还剩 20 条/);
  // 5 秒轮询走同一个 loadLogs:展开数保留
  await h.run('loadLogs()');
  assert.equal(logModels(h).length, 100, '轮询不能把展开状态冲掉');
  h.run('showMoreLogs()');
  assert.equal(logModels(h).length, 120);
  assert.doesNotMatch(h.get('logs-body').innerHTML, /showMoreLogs/, '全部显示后不再有「显示更多」');
  // 筛选条件变了就是另一份列表,回到默认 50 行
  h.get('f-model').value = 'm-';
  await h.run('loadLogs()');
  assert.equal(logModels(h).length, 50);
});

test('诊断表状态列:人话徽章当主文案,状态码是 dim 小字;断流的 200 仍算失败,没拿到响应不显示 0', async () => {
  const h = await harness();
  await withLogs(h, [
    { ...logRow(4), status: 200 },
    { ...logRow(3), status: 200, err_class: 'stream_aborted', err: 'upstream stream ended early' },
    { ...logRow(2), status: 502 },
    { ...logRow(1), status: 0, err_class: 'network_error' },
  ]);
  const cells = [...h.get('logs-body').innerHTML.matchAll(/<td class="num c-status">([\s\S]*?)<\/td>/g)].map(m => m[1]);
  assert.match(cells[0], /title="HTTP 200"><span class="badge ok badge-dot">成功<\/span><span class="req-st-code">200<\/span>/);
  assert.match(cells[1], /title="HTTP 200 · stream_aborted · upstream stream ended early"><span class="badge err badge-dot">失败<\/span><span class="req-st-code">200</);
  assert.match(cells[2], /badge err badge-dot">失败<\/span><span class="req-st-code">502</);
  assert.match(cells[3], /title="没有拿到上游响应 · network_error"><span class="badge err badge-dot">失败<\/span><\/span>$/);
  assert.doesNotMatch(cells.join(''), /code-pill|>0</, '旧的状态码方块和「0」都不再出现');
});

test('对话名是系统指令时显示人话,原文留在 title,搜索仍按原文命中', async () => {
  const data = fixture();
  const raw = '# AGENTS.md instructions <INSTRUCTIONS> <!-- tinyfish -->';
  data.sessions[0].label = raw;
  data.sessions[1].label = '<environment_context> cwd=/tmp';
  const h = await harness(data);
  h.run("view = 'sessions'; renderSessions()");
  assert.match(rowOf(h, 'alpha001'), new RegExp(`<span class="lbl lbl-system" title="${raw.replace(/</g, '&lt;').replace(/>/g, '&gt;')}">系统指令，无标题</span>`));
  assert.match(rowOf(h, 'beta002'), /lbl-system" title="&lt;environment_context&gt; cwd=\/tmp">系统指令，无标题/);
  assert.equal(h.get('sess-body').innerHTML.includes('&lt;INSTRUCTIONS&gt;</span>'), false, '原文不当主文案');
  h.run("setSessQuery('tinyfish')");
  assert.equal((h.get('sess-body').innerHTML.match(/<tr data-session=/g) || []).length, 1, '搜索面仍是原始对话名');
  // 普通标题照常显示;#开头的真实用户标题不属于注入块白名单。
  data.sessions[0].label = '修复登录跳转';
  const plain = await harness(data);
  plain.run("view = 'sessions'; renderSessions()");
  assert.match(rowOf(plain, 'alpha001'), /<span class="lbl" title="修复登录跳转">修复登录跳转<\/span>/);
});

test('会话标题注入白名单支持大小写和属性,普通Markdown与未知标签正文保留', async () => {
  const h = await harness();
  h.run("view = 'sessions'; renderSessions()");
  const render = label => h.run(`sessionLabelHtml(${JSON.stringify(label)})`);
  for (const label of ['# AGENTS.md instructions', '# CLAUDE.md rules', '<INSTRUCTIONS source="file">rules', '<environment_context cwd="/tmp">env', '<USER_INSTRUCTIONS priority="high">rules', '<System-Reminder role="system">hint']) {
    assert.match(render(label), /lbl-system.*系统指令，无标题/, label);
  }
  for (const label of ['# 修复登录问题', '#123 真实标题', '# AGENTS.md-notes', 'AGENTS.md 文件在哪']) {
    assert.doesNotMatch(render(label), /lbl-system/, label);
    assert.ok(render(label).includes('>' + label + '</span>'), label);
  }
  assert.match(render('<session id="123">修复登录跳转</session>'), /title="&lt;session id=&quot;123&quot;&gt;修复登录跳转&lt;\/session&gt;">修复登录跳转<\/span>/);
  assert.match(render('<custom><b>真实提问</b></custom>'), />真实提问<\/span>/);
  assert.match(h.get('sess-chips').innerHTML, /活跃会话/);
  assert.doesNotMatch(h.get('sess-chips').innerHTML, /活跃对话/);
});

test('分槽表显隐显式写data状态,WebKit不依赖动态has', async () => {
  const h = await harness();
  h.run('renderSlotStats({reqs: 1, by_slot: {main: {reqs: 1, in: 10, out: 5, cache: 0}}})');
  assert.equal(h.get('slot-stats-panel').dataset.hasRows, 'true');
  assert.equal(h.get('slot-stats-table').hidden, false);
  h.run('renderSlotStats({reqs: 0, by_slot: {}})');
  assert.equal(h.get('slot-stats-panel').dataset.hasRows, 'false');
  assert.equal(h.get('slot-stats-table').hidden, true);
  const css = fs.readFileSync(path.join(__dirname, '../public/styles/observe.css'), 'utf8');
  assert.doesNotMatch(css, /:has\(/, 'observe状态用JS class/data,无运行时has');
  assert.match(css, /\.c-usage b::after[^}]*content: "次"/);
  assert.match(css, /\.c-usage span::before[^}]*content: "入\/出 /);
});

test('compactUnchanged:载入后为真并禁用保存,改动后为假,服务端版本变化也不算一致', async () => {
  const data = fixture();
  data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: '' }, providers: [data.providers.claude[0]], rules: [] };
  const h = await harness(data);
  assert.equal(h.run('compactUnchanged()'), true);
  assert.equal(h.get('compact-msg').textContent, '压缩选择与上次载入一致。');
  assert.equal(h.get('save-compact').disabled, true, '没有改动时保存按钮禁用(同 #save-window)');
  h.run("pickCompactModel('claude-alt')");
  assert.equal(h.run('compactUnchanged()'), false);
  assert.equal(h.get('save-compact').disabled, false);
  h.run('loadCompactDraft()');
  assert.equal(h.run('compactUnchanged()'), true, '重新载入后回到一致');
  h.run("state.compact.revision = 'rev-two'");
  assert.equal(h.run('compactUnchanged()'), false, '服务端规则变了就不是「与上次载入一致」');
});

test('备份行:文件名、大小、时间、摘要各有 class,摘要同时进文件名 title(手机上摘要列收起)', async () => {
  const h = await harness();
  const card = h.run(`backupDirCard({ id: 'claude', label: 'Claude 设置', ok: true, dir: '/tmp/x', total: 1,
    backups: [{ name: 'settings.json.bak-mixui-20260101-000000-000-abcd', size: 2048, iso: '2026-01-01T00:00:00.000Z', sha256_12: 'abcdef012345' }] }, 5)`);
  assert.match(card, /<td class="mono bk-name" title="settings\.json\.bak-mixui-20260101-000000-000-abcd\n摘要 abcdef012345">/);
  assert.match(card, /<td class="num bk-size" title="2,048 字节">2\.0KB<\/td>/);
  assert.match(card, /<td class="mono bk-time" title="[^"]+">/);
  assert.match(card, /<td class="mono bk-sha">abcdef012345<\/td>/);
});


test('会话活动显示真实落点、日志和删除操作；旧后端不增加绑定交互', async () => {
  const h = await harness();
  h.run("view = 'sessions'; renderSessions()");
  assert.match(rowOf(h, 'alpha001'), /Alpha/);
  assert.match(rowOf(h, 'beta002'), /暂无/);
  assert.match(rowOf(h, 'alpha001'), /gotoLogs\(/);
  assert.match(rowOf(h, 'alpha001'), /deleteSession\(/);
  assert.doesNotMatch(rowOf(h, 'alpha001'), /sess-bind|c-binding/);
  assert.equal(h.get('sess-binding-head').hidden, true);
  assert.doesNotMatch(h.get('sess-body').innerHTML + html, /pinSession|openRouting|routing-mask|只改 .+ 槽/);
});

test('稳定身份才显示绑定编辑；同组启用渠道与 Key、旧 Pin 保留、完整会话 ID 编码与重置默认', async () => {
  const data = fixture();
  Object.assign(data.sessions[0], { session_binding_editable: true, session_binding: { provider: 'a1', key_id: 'removed-key' } });
  Object.assign(data.sessions[1], { session_binding_editable: false, session_binding: null });
  const h = await harness(data);
  h.run("view = 'sessions'; renderSessions()");
  const editable = rowOf(h, 'alpha001');
  assert.match(editable, /sess-binding-value" title="Alpha · Key removed-key">Alpha · Key removed-key/);
  assert.match(editable, /sess-binding-warning/);
  assert.match(editable, /class="small sess-bind"[^>]*onclick="openSessionBinding\(&quot;sess-full-key-alpha0000000000000001&quot;\)"/);
  assert.match(rowOf(h, 'beta002'), /没有稳定会话身份，不能绑定/);
  assert.equal(h.get('sess-binding-head').hidden, false);
  h.run("openSessionBinding('sess-full-key-alpha0000000000000001')");
  assert.match(h.get('sess-binding-provider').innerHTML, /Alpha/);
  assert.doesNotMatch(h.get('sess-binding-provider').innerHTML, /Disabled Co/);
  assert.match(h.get('sess-binding-provider').innerHTML, /默认路由/);
  assert.match(h.get('sess-binding-key').innerHTML, /不可用 Key · 保留原选择/);
  assert.equal(h.get('sess-binding-key').disabled, false);
  assert.equal(h.get('sess-binding-save').disabled, true, '不可用原绑定不能静默提交');
  h.run("changeSessionBindingKey('k2')");
  assert.equal(h.get('sess-binding-save').disabled, false);
  h.run('resetSessionBinding()');
  assert.equal(h.get('sess-binding-save').disabled, false);
  assert.equal(h.run('sessionBindingDraft.binding.provider'), '');
  assert.equal(h.run('sessionBindingDraft.binding.key_id'), '');
  await h.run('saveSessionBinding()');
  const request = h.requests.find(r => r.method === 'PUT');
  assert.equal(request.url, '/api/sessions/sess-full-key-alpha0000000000000001/binding');
  assert.deepEqual(request.body, { binding: null });
  assert.equal(data.sessions[0].session_binding, null);
  assert.doesNotMatch(JSON.stringify(request), /sk-secret-account-one|sk-secret-account-two|key_masked|sk-secret/);
  assert.equal(h.get('sess-binding-mask').classList.contains('show'), false);
});

test('已保存绑定与最近实际请求 Key 分开呈现且不泄漏密文；编辑器值不受轮询重置', async () => {
  const data = fixture();
  Object.assign(data.sessions[0], {
    session_binding_editable: true, session_binding: { provider: 'a1', key_id: 'k1' },
    actual: { provider: 'a1', provider_name: 'Alpha', model: 'claude-special', key_id: 'k2', key_source: 'key_fallback', slot: 'main', sticky: true, status: 200, ts: 1700000009000 },
  });
  const h = await harness(data);
  h.run("view = 'sessions'; renderSessions()");
  const row = rowOf(h, 'alpha001');
  assert.match(row, /Account One/);
  assert.match(row, /Account Two/);
  assert.match(row, /k2[\s\S]*自动回退/);
  assert.doesNotMatch(row, /sk-secret-account-one|sk-secret-account-two|Account One[^<]*\*\*\*/);
  h.run("openSessionBinding('sess-full-key-alpha0000000000000001'); changeSessionBindingKey('k2')");
  const editor = h.get('sess-binding-provider').value;
  const keyId = h.get('sess-binding-key').value;
  await h.run('refresh()');
  assert.equal(h.get('sess-binding-provider').value, editor);
  assert.equal(h.get('sess-binding-key').value, keyId);
});

test('离线切换只更新会话绑定控件可用性，不重绘列表或覆盖编辑草稿', async () => {
  const data = fixture();
  Object.assign(data.sessions[0], { session_binding_editable: true, session_binding: { provider: 'a1', key_id: 'k1' } });
  const h = await harness(data);
  h.run("view = 'sessions'; renderSessions(); openSessionBinding('sess-full-key-alpha0000000000000001'); changeSessionBindingKey('k2')");
  const writes = h.get('sess-body').htmlWrites;
  h.run('online = false; updateSessionBindingActions()');
  assert.equal(h.get('sess-bind-sess-full-key-alpha0000000000000001').disabled, true);
  assert.equal(h.get('sess-binding-provider').disabled, true);
  assert.equal(h.get('sess-binding-key').disabled, true);
  assert.equal(h.get('sess-binding-cancel').disabled, false, '离线仍可取消编辑');
  assert.equal(h.get('sess-body').htmlWrites, writes, '离线状态更新不重绘表格');
  assert.equal(h.get('sess-binding-key').value, 'k2', '离线状态更新不覆盖编辑草稿');
  h.run('online = true; updateSessionBindingActions()');
  assert.equal(h.get('sess-bind-sess-full-key-alpha0000000000000001').disabled, false);
  assert.equal(h.get('sess-binding-provider').disabled, false);
  assert.equal(h.get('sess-binding-key').disabled, false);
});
