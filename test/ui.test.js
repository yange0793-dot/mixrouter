'use strict';
// No browser, dependencies, network requests or user configuration writes.
// Execute the real inline script with a deliberately small DOM/fetch boundary.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const source = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).join('\n');
const script = new vm.Script(source, { filename: 'public/index.html:inline' });

function fixture() {
  return {
    version: 'test', proxy_port: 8787, ui_port: 8788, uptime_s: 125,
    stats: { reqs: 12, inTok: 100, outTok: 40 },
    providers: {
      claude: [
        { id: 'a1', name: 'Alpha', base_url: 'https://anthropic.example', models: ['claude-special'], slots: { opus: 'slot-model' }, enabled: true, key_masked: '***',
          keys: [{ id: 'k1', label: 'Account One', enabled: true }, { id: 'k2', label: 'Account Two', enabled: true }, { id: 'k-off', label: 'Disabled Key', enabled: false }], active_key: 'k1' },
        { id: 'a2', name: 'Disabled', base_url: 'https://old.example', models: ['claude-old'], enabled: false },
      ],
      codex: [
        { id: 'o1', name: 'Beta', base_url: 'https://openai.example/v1', model: 'gpt-test', wire_api: 'responses', enabled: true },
        { id: 'o2', name: 'Chat gateway', base_url: 'https://chat.example/v1', model: 'text-model', wire_api: 'chat', enabled: false },
      ],
    },
    current: { claude: 'a1', codex: null, zcode: null },
    live: {
      claude: { base_url: 'https://anthropic.example', model: 'claude-special', match: true, router: false },
      codex: { base_url: '', match: true, router: false },
      zcode: { base_url: '', model: '', match: true, router: false },
    },
    router: { id: '@router', url: 'http://127.0.0.1:8787', claude_base: 'http://127.0.0.1:8787', codex_base: 'http://127.0.0.1:8787/v1', zcode_base: 'http://127.0.0.1:8787/custom' },
    routes: { rules: [{ id: 'r1', match: 'claude', provider: 'a1', model: '', enabled: true, pool: [], when: {} }], default: { provider: 'a1', model: '', pool: [] } },
    slots: {
      claude: ['main', 'opus', 'sonnet', 'haiku', 'subagent'].map(name => ({
        name, alias: 'mixr-' + name,
        env: { main: 'ANTHROPIC_MODEL', subagent: 'CLAUDE_CODE_SUBAGENT_MODEL' }[name] || 'ANTHROPIC_DEFAULT_' + name.toUpperCase() + '_MODEL',
        provider: name === 'main' ? 'a1' : '', provider_name: name === 'main' ? 'Alpha' : '', enabled: true,
        model: name === 'main' ? 'claude-special' : '',
      })),
      codex: [],
    },
    sessions: [], cooldowns: [],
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
  for (const id of ['rules-box', 'def-box', 'save-routes', 'add-rule']) get(id).parentElement = get('view-routes');
  for (const [parent, ids] of [['compact-panel', ['compact-provider', 'compact-model', 'compact-model-custom', 'compact-key']],
    ['compact-window-panel', ['window-scope', 'window-project', 'window-value']]]) {
    for (const id of ids) get(id).parentElement = get(parent);
    get(parent).parentElement = get('view-routes');
  }
  for (const [maskId, controls] of [['mask', ['m-name', 'm-base', 'm-key', 'save-provider']], ['confirm-mask', ['confirm-cancel', 'confirm-ok']]]) {
    const mask = get(maskId); mask.modal = new Element(maskId + '-dialog'); mask.modal.parentElement = mask;
    mask.children = controls.map(id => { const el = get(id); el.parentElement = mask; return el; });
  }
  get('provider-filter').value = 'all'; get('logs-auto').checked = true;
  const requests = [];
  const slots = structuredClone(data.slots || { claude: [], codex: [] });
  let failState = false;
  // windowListeners 供压缩窗口的 beforeunload 断言;intervals 让分槽统计的 5 秒自动刷新能被手动触发。
  const windowListeners = new Map(), intervals = new Map();
  let timerId = 0;
  const context = vm.createContext({
    document, window: { addEventListener(name, callback) { (windowListeners.get(name) || windowListeners.set(name, []).get(name)).push(callback); } }, console, URL, URLSearchParams, AbortController, structuredClone,
    setTimeout() { return 1; }, clearTimeout() {},
    setInterval(fn) { const id = ++timerId; intervals.set(id, fn); return id; }, clearInterval(id) { intervals.delete(id); },
    fetch: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : undefined;
      requests.push({ url, method: options.method || 'GET', body });
      if (url === '/api/state') {
        if (failState) throw new Error('simulated disconnect');
        return { ok: true, json: async () => structuredClone(data) };
      }
      if (url === '/api/stats') return { ok: true, json: async () => ({ reqs: 12, ok_rate: 100, inTok: 100, outTok: 40, cache: 0 }) };
      if (url === '/api/slots' && options.method === 'PUT') {
        // 模拟真实服务端:合并槽位改动后返回最新槽位表(slotsPublic)
        for (const app of ['claude', 'codex']) {
          const patch = body?.[app];
          if (!patch || typeof patch !== 'object') continue;
          for (const [name, val] of Object.entries(patch)) {
            if (val === null) { const i = slots[app].findIndex(s => s.name === name); if (i >= 0) slots[app].splice(i, 1); continue; }
            const entry = slots[app].find(s => s.name === name);
            if (entry) Object.assign(entry, val);
          }
        }
        return { ok: true, json: async () => ({ ok: true, slots: structuredClone(slots) }) };
      }
      if (url.startsWith('/api/compact/window')) {
        const query = new URL(url, 'http://localhost').searchParams;
        const scope = options.method === 'POST' ? body.scope : query.get('scope') || 'global';
        const project = options.method === 'POST' ? body.project || '' : query.get('project') || '';
        const canonicalProject = project.startsWith('/tmp/') ? '/private' + project : project;
        const target = scope === 'global' ? '/home/test/.claude/settings.json' : canonicalProject + '/.claude/' + (scope === 'local' ? 'settings.local.json' : 'settings.json');
        const layers = structuredClone(data.window?.layers || [{ scope: 'global', file: '/home/test/.claude/settings.json', exists: true, value: data.window?.value ?? 'auto', env_override: false }]);
        if (!layers.some(layer => layer.scope === scope)) layers.push({ scope, file: target, exists: false, value: 'auto', env_override: false });
        const selectedLayer = layers.find(layer => layer.scope === scope);
        const value = options.method === 'POST' ? body.value : selectedLayer.value;
        selectedLayer.value = value;
        if (options.method === 'POST') data.window = { ...data.window, scope, project: canonicalProject, value, layers, revision: 'window-saved' };
        const top = layers.filter(layer => typeof layer.value === 'number').at(-1);
        const window = { scope, project: canonicalProject, target,
          revision: data.window?.revision || 'window-one', value, layers,
          configured: { value: top?.value || 'auto', source: top?.scope || 'auto' },
          coverage: { project_checked: !!canonicalProject, overridden_by: top && layers.indexOf(top) > layers.indexOf(selectedLayer) ? top.scope : null, environment_override: !!data.window?.environment_override || layers.some(layer => layer.env_override) },
          warnings: data.window?.warnings || ['磁盘配置不代表运行中会话'], min: 100000, max: 1000000, restart_required: true };
        return { ok: true, json: async () => options.method === 'POST' ? { ok: true, window, backup: '/tmp/backup' } : { window } };
      }
      if (url === '/api/compact' && options.method === 'POST') {
        data.compact = { ...data.compact, revision: 'saved-revision', mode: 'single', selection: { provider: body.provider, model: body.model, ...(Object.hasOwn(body, 'key_id') ? { key_id: body.key_id } : {}) } };
        data.routes_revision = 'saved-revision';
        data.routes = { ...data.routes, rules: data.routes.rules.map(r => ({ ...r })) };
        return { ok: true, json: async () => ({ ok: true, compact: structuredClone(data.compact), routes: structuredClone(data.routes) }) };
      }
      if (url.startsWith('/api/logs')) return { ok: true, json: async () => ({ logs: [] }) };
      return { ok: true, json: async () => ({ ok: true, id: 'created-id' }) };
    },
  });
  const run = code => vm.runInContext(code, context);
  script.runInContext(context);
  await run('refreshTask');
  return {
    data, get, run, requests, document, listeners, windowListeners, tabs, intervals,
    disconnect(value = true) { failState = value; },
    async confirm(code) { const result = run(code); run('finishConfirm(true)'); await result; },
  };
}

test('压缩选择独立于通用路由草稿，显示实际池模型，后台刷新不覆盖自定义值', async () => {
  const data = fixture();
  data.routes_revision = 'rev-one';
  data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'mixed', selection: null, providers: [data.providers.claude[0]],
    rules: [{ id: 'renamed', kind: 'global', enabled: true, strategy: 'priority', has_pool: true,
      targets: [{ provider: 'a1', name: 'Alpha', model: 'actual-pool-model', enabled: true, key_id: '', key_label: 'Account One', key_available: true }] }] };
  const h = await harness(data);
  assert.match(h.get('compact-current').innerHTML, /actual-pool-model/);
  assert.equal(h.run('compactDraft.provider'), '', '混合落点不能假显示成单一已选渠道');
  h.run("pickCompactProvider('a1'); pickCompactModel('__custom__'); document.getElementById('compact-model-custom').value = 'draft-model'; setCompactCustom('draft-model')");
  assert.equal(h.run('routesDirty'), false);
  for (const listener of h.get('view-routes').events.input) listener({ target: h.get('compact-model-custom') });
  assert.equal(h.run('routesDirty'), false, '压缩控件冒泡事件不能污染通用路由草稿');
  assert.equal(h.run('compactDirty'), true);
  data.compact.revision = 'rev-two'; await h.run('refresh()');
  assert.equal(h.run('compactDraft.model'), 'draft-model');
  assert.equal(h.get('compact-model-custom').value, 'draft-model');
  assert.match(h.get('compact-msg').textContent, /服务端/);
  await h.run('saveRoutes()');
  assert.equal(h.requests.some(r => r.url === '/api/routes' && r.method === 'PUT'), false, '压缩草稿未保存时不能写回旧通用草稿');
  h.run('compactDirty = false; routesDirty = true');
  await h.run('saveCompact()');
  assert.equal(h.requests.some(r => r.url === '/api/compact' && r.method === 'POST'), false, '通用草稿未保存时不能提交压缩选择');
});

test('压缩保存带版本号、确认替换备池，自动刷新保留保存中的后续编辑', async () => {
  const data = fixture(); data.routes_revision = 'rev-one';
  data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: '' },
    providers: [data.providers.claude[0]], rules: [] };
  const h = await harness(data);
  h.run("pickCompactProvider('a1'); pickCompactModel('__custom__'); setCompactCustom('new-model')");
  const saving = h.run('saveCompact()');
  assert.match(h.get('confirm-text').textContent, /备池/);
  h.run('finishConfirm(true)'); await saving;
  const req = h.requests.findLast(r => r.url === '/api/compact' && r.method === 'POST');
  assert.deepEqual(req.body, { provider: 'a1', model: 'new-model', key_id: '', expected_revision: 'rev-one' });
  assert.equal(h.run('compactDirty'), false);
  assert.equal(h.run('routesBaseRevision'), 'saved-revision');
  assert.equal(h.run('JSON.stringify(routesDraft) === JSON.stringify(state.routes)'), true);
});

test('压缩提交等待响应时的新编辑仍留在草稿，确认期间变更不冒充已保存', async () => {
  const data = fixture(); data.routes_revision = 'rev-one';
  data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: '' }, providers: [data.providers.claude[0]], rules: [] };
  const h = await harness(data);
  h.run("pickCompactModel('__custom__'); setCompactCustom('submitted'); globalThis.pendingCompact = null; const realFetch = fetch; globalThis.fetch = (url, opt) => url === '/api/compact' ? new Promise(resolve => { pendingCompact = async () => resolve(await realFetch(url,opt)); }) : realFetch(url,opt)");
  const saving = h.run('saveCompact()'); h.run('finishConfirm(true)');
  await new Promise(resolve => setImmediate(resolve));
  h.run("setCompactCustom('typed-later')");
  await h.run('pendingCompact()'); await saving;
  assert.equal(h.run('compactDirty'), true);
  assert.equal(h.run('compactDraft.model'), 'typed-later');
  assert.equal(h.requests.findLast(r => r.url === '/api/compact').body.model, 'submitted');
});

test('压缩确认框打开后改了草稿，保存原选择不能清除新草稿', async () => {
  const data = fixture(); data.routes_revision = 'rev-one';
  data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: '' }, providers: [data.providers.claude[0]], rules: [] };
  const h = await harness(data);
  h.run("pickCompactModel('__custom__'); setCompactCustom('before-confirm')");
  const saving = h.run('saveCompact()');
  h.run("setCompactCustom('changed-during-confirm'); finishConfirm(true)"); await saving;
  assert.equal(h.requests.findLast(r => r.url === '/api/compact').body.model, 'before-confirm');
  assert.equal(h.run('compactDirty'), true);
  assert.equal(h.run('compactDraft.model'), 'changed-during-confirm');
});

test('旧服务或不完整 Key 契约禁用选择，但渠道与模型仍按旧接口可保存', async () => {
  for (const missing of ['capability', 'keys', 'selection']) {
    const data = fixture();
    data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: '' }, providers: [data.providers.claude[0]], rules: [] };
    if (missing === 'capability') delete data.compact.key_selection_supported;
    if (missing === 'keys') delete data.compact.providers[0].keys;
    if (missing === 'selection') delete data.compact.selection.key_id;
    const h = await harness(data);
    assert.equal(h.get('compact-key').disabled, true);
    assert.match(h.get('compact-key-hint').textContent, /当前服务端尚不支持指定Key，更新服务后可用/);
    h.run("pickCompactKey('k2'); pickCompactModel('__custom__'); setCompactCustom('legacy-model')");
    assert.equal(h.run('compactDraft.key_id'), '');
    const saving = h.run('saveCompact()');
    assert.match(h.get('confirm-text').textContent, /本次只保存渠道与模型/);
    h.run('finishConfirm(true)'); await saving;
    assert.deepEqual(h.requests.findLast(r => r.url === '/api/compact').body, { provider: 'a1', model: 'legacy-model', expected_revision: 'rev-one' });
  }
});

test('刷新或确认期间退回旧服务不静默提交固定 Key，既有草稿保留', async () => {
  const data = fixture();
  data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: '' }, providers: [data.providers.claude[0]], rules: [] };
  const h = await harness(data);
  h.run("pickCompactKey('k2')");
  const saving = h.run('saveCompact()');
  delete data.compact.key_selection_supported;
  await h.run('refresh()'); h.run('finishConfirm(true)'); await saving;
  assert.equal(h.get('compact-key').disabled, true);
  assert.equal(h.get('compact-key').value, 'k2');
  assert.equal(h.run('compactDraft.key_id'), 'k2');
  assert.equal(h.run('compactDirty'), true);
  assert.match(h.get('compact-key-hint').textContent, /草稿保留.*不能提交给旧服务/);
  assert.equal(h.requests.some(r => r.url === '/api/compact'), false);
  await h.run('saveCompact()');
  assert.equal(h.requests.some(r => r.url === '/api/compact'), false);
});

test('响应未确认 Key 时不冒充保存成功，保留草稿并提示模型可能已写入', async () => {
  const data = fixture();
  data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: '' }, providers: [data.providers.claude[0]], rules: [] };
  const h = await harness(data);
  h.run("pickCompactKey('k2'); const realFetch = fetch; globalThis.fetch = async (url, opt) => { const response = await realFetch(url,opt); if (url !== '/api/compact') return response; const result = await response.json(); delete result.compact.key_selection_supported; delete result.compact.selection.key_id; return { ok:true, json:async () => result }; }");
  await h.confirm('saveCompact()');
  assert.equal(h.run('compactDraft.key_id'), 'k2');
  assert.equal(h.run('compactDirty'), true);
  assert.match(h.get('toast').textContent, /未确认 Key 选择.*模型可能已写入.*草稿保留/);
  assert.equal(h.get('compact-key').disabled, true);
});

test('压缩 Key 仅显示标签与 ID，固定选择不改 active_key 或通用草稿', async () => {
  const data = fixture();
  data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: '' }, providers: [data.providers.claude[0]], rules: [] };
  // Even accidental extra fields must not be rendered by the compaction control.
  data.compact.providers[0].keys[0] = { ...data.compact.providers[0].keys[0], key: 'raw-fixture-secret', key_masked: 'masked-fixture-secret' };
  const h = await harness(data);
  assert.equal(h.get('compact-key').value, '');
  assert.match(h.get('compact-key').innerHTML, /Account Two（k2）/);
  assert.match(h.get('compact-key').innerHTML, /value="k-off" disabled/);
  assert.doesNotMatch(h.get('compact-key').innerHTML + h.get('compact-key-hint').textContent, /raw-fixture-secret|masked-fixture-secret/);
  h.run("pickCompactKey('k2')");
  for (const event of ['input', 'change']) for (const listener of h.get('view-routes').events[event]) listener({ target: h.get('compact-key') });
  assert.equal(h.run('routesDirty'), false);
  assert.equal(h.run('compactDirty'), true);
  const saving = h.run('saveCompact()');
  assert.match(h.get('confirm-text').textContent, /两条压缩规则.*Account Two（k2）.*普通模型.*active_key.*不变/);
  h.run('finishConfirm(true)'); await saving;
  assert.deepEqual(h.requests.findLast(r => r.url === '/api/compact').body, { provider: 'a1', model: 'claude-special', key_id: 'k2', expected_revision: 'rev-one' });
  assert.equal(data.providers.claude[0].active_key, 'k1');
  assert.equal(h.run('compactDraft.key_id'), 'k2');
  assert.equal(h.run('compactDirty'), false);
  h.run("pickCompactProvider('a2')");
  assert.equal(h.run('compactDraft.key_id'), '');
  assert.equal(h.get('compact-key').value, '');
});

test('失效固定 Key 明确保留，不自动改选第一项；刷新后的停用同样显示', async () => {
  const data = fixture();
  data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: 'removed-key' }, providers: [data.providers.claude[0]],
    rules: [{ id: 'compact-global', enabled: true, targets: [{ name: 'Alpha', model: 'claude-special', enabled: true, key_id: 'removed-key', key_label: 'Old Account', key_available: false }] }] };
  const h = await harness(data);
  assert.equal(h.get('compact-key').value, 'removed-key');
  assert.equal(h.run('compactDraft.key_id'), 'removed-key');
  assert.match(h.get('compact-key').innerHTML, /已失效 Key（removed-key）.*保留原选择/);
  assert.match(h.get('compact-current').innerHTML, /Old Account.*Key 不可用/);
  await h.run('saveCompact()');
  assert.equal(h.requests.some(r => r.url === '/api/compact'), false);
  h.run("pickCompactKey('k2')");
  data.compact.providers[0].keys[1].enabled = false;
  await h.run('refresh()');
  assert.equal(h.run('compactDraft.key_id'), 'k2');
  assert.equal(h.get('compact-key').value, 'k2');
  assert.match(h.get('compact-key-hint').textContent, /不可用.*选择仍保留/);
  await h.run('saveCompact()');
  assert.equal(h.requests.some(r => r.url === '/api/compact'), false);
  h.run("pickCompactKey('')");
  await h.confirm('saveCompact()');
  assert.equal(h.requests.findLast(r => r.url === '/api/compact').body.key_id, '');
});

test('Key 草稿在刷新、确认和保存等待期间保持独立，不被保存响应吞掉', async () => {
  const data = fixture();
  data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: '' }, providers: [data.providers.claude[0]], rules: [] };
  const h = await harness(data);
  h.run("pickCompactKey('k2')"); await h.run('refresh()');
  assert.equal(h.get('compact-key').value, 'k2');
  h.run("globalThis.pendingKey = null; const realFetch = fetch; globalThis.fetch = (url, opt) => url === '/api/compact' ? new Promise(resolve => { pendingKey = async () => resolve(await realFetch(url,opt)); }) : realFetch(url,opt)");
  const saving = h.run('saveCompact()');
  h.run("pickCompactKey('k1'); finishConfirm(true)");
  await new Promise(resolve => setImmediate(resolve));
  h.run("pickCompactKey('')"); await h.run('refresh()');
  await h.run('pendingKey()'); await saving;
  assert.equal(h.requests.findLast(r => r.url === '/api/compact').body.key_id, 'k2');
  assert.equal(h.run('compactDraft.key_id'), '');
  assert.equal(h.get('compact-key').value, '');
  assert.equal(h.run('compactDirty'), true);
  assert.equal(h.run('routesDirty'), false);
});

test('压缩窗口显示各层来源与覆盖警告，不自动写配置', async () => {
  const data = fixture();
  data.window = { scope: 'global', value: 1000000, revision: 'window-one',
    layers: [{ scope: 'global', file: '/home/test/.claude/settings.json', exists: true, value: 1000000, env_override: false },
      { scope: 'project', file: '/project/.claude/settings.json', exists: true, value: 256000, env_override: false },
      { scope: 'local', file: '/project/.claude/settings.local.json', exists: false, value: 'auto', env_override: false }],
    configured: { value: 256000, source: 'project' }, warnings: ['所选层被 project 层覆盖'] };
  const h = await harness(data);
  h.run("document.getElementById('window-project').value='/project'");
  await h.run('loadCompactWindow()');
  assert.match(h.get('window-current').textContent, /1000000/);
  assert.match(h.get('window-layers').innerHTML, /256000/);
  assert.match(h.get('window-warnings').textContent, /project 层覆盖/);
  assert.match(h.get('window-restart').textContent, /不会热改.*新开会话.*\/autocompact/);
  assert.equal(h.requests.some(r => r.url.startsWith('/api/compact/window') && r.method === 'POST'), false);
});

test('被项目覆盖的全局保存显著告知无效，可只读取覆盖层而不写配置', async () => {
  const data = fixture(); data.window = { value: 255000,
    layers: [{ scope: 'global', file: '/home/test/.claude/settings.json', exists: true, value: 255000 },
      { scope: 'project', file: '/project/.claude/settings.json', exists: true, value: 256000 }] };
  const h = await harness(data);
  h.run("document.getElementById('window-project').value='/project'");
  await h.run('loadCompactWindow()');
  assert.match(h.get('window-coverage-text').textContent, /被项目层覆盖.*256000.*不会改变/);
  assert.equal(h.get('window-edit-override').hidden, false);
  assert.equal(h.get('window-coverage').classList.contains('offline'), true);
  h.run("setWindowValue('500k')");
  const saving = h.run('saveCompactWindow()');
  assert.match(h.get('confirm-text').textContent, /全局只改全局.*被项目层覆盖.*不会改变/);
  h.run('finishConfirm(true)'); await saving;
  assert.match(h.get('window-msg').textContent, /仍被项目层覆盖.*256000/);
  assert.match(h.get('toast').textContent, /仍被项目层覆盖.*不会改变/);
  assert.equal(data.window.layers[1].value, 256000);
  const postCount = h.requests.filter(r => r.method === 'POST').length;
  await h.run('editWindowOverride()');
  assert.equal(h.get('window-scope').value, 'project');
  assert.equal(h.get('window-value').value, '256000');
  assert.equal(h.requests.findLast(r => r.url.startsWith('/api/compact/window')).url, '/api/compact/window?scope=project&project=%2Fproject');
  assert.equal(h.requests.filter(r => r.method === 'POST').length, postCount, '跳到覆盖层只读取，不能自动删除或同步');
  assert.equal(h.get('window-edit-override').hidden, true);
});

test('未知项目与环境覆盖在确认及保存结果中都保持显著，auto 不声称清除覆盖', async () => {
  const data = fixture(); data.window = { value: 255000, environment_override: true };
  const h = await harness(data); await h.run('loadCompactWindow()');
  assert.match(h.get('window-coverage-text').textContent, /项目未检查.*环境覆盖.*不能清除/);
  assert.equal(h.get('window-edit-override').hidden, true);
  h.run("setWindowValue('auto')");
  const saving = h.run('saveCompactWindow()');
  assert.match(h.get('confirm-text').textContent, /只删除这一层.*不删除其他层或环境.*项目未检查.*不能清除/);
  h.run('finishConfirm(true)'); await saving;
  for (const id of ['window-msg', 'toast']) assert.match(h.get(id).textContent, /项目未检查.*环境覆盖.*不能清除/);
  assert.match(h.get('window-restart').textContent, /claude --continue.*\/autocompact <值>.*写用户层.*项目或环境覆盖/);
  assert.equal(h.requests.filter(r => r.url.startsWith('/api/compact/window?')).length, 1, '不扫描未知项目');
});

test('编辑覆盖层先处理草稿，目录变化不能误用旧覆盖信息', async () => {
  const data = fixture(); data.window = { layers: [
    { scope: 'global', file: '/home/test/.claude/settings.json', exists: true, value: 255000 },
    { scope: 'project', file: '/project/.claude/settings.json', exists: true, value: 256000 },
    { scope: 'local', file: '/project/.claude/settings.local.json', exists: true, value: 350000 }] };
  const h = await harness(data);
  h.run("document.getElementById('window-project').value='/project'; document.getElementById('window-scope').value='project'");
  await h.run('loadCompactWindow()'); h.run("setWindowValue('400k')");
  const canceled = h.run('editWindowOverride()'); h.run('finishConfirm(false)'); await canceled;
  assert.equal(h.get('window-value').value, '400k'); assert.equal(h.get('window-scope').value, 'project');
  const load = h.run('editWindowOverride()'); h.run('finishConfirm(true)'); await load;
  assert.equal(h.get('window-scope').value, 'local'); assert.equal(h.get('window-value').value, '350000');
  assert.match(h.get('window-current').textContent, /settings.local.json/);
  assert.equal(h.requests.some(r => r.method === 'POST'), false);
  h.run("document.getElementById('window-project').value='/another'; windowProjectChanged()");
  assert.equal(h.get('window-edit-override').hidden, true);
  assert.match(h.get('window-coverage-text').textContent, /尚未检查/);
});

test('窗口读取期间的新值保留且覆盖提示仍更新，保存期间换目录不会重绘旧值', async () => {
  const h = await harness();
  h.run("globalThis.pendingRead = null; const realFetch = fetch; globalThis.fetch = (url, opt) => url.startsWith('/api/compact/window?') ? new Promise(resolve => { pendingRead = async () => resolve(await realFetch(url,opt)); }) : realFetch(url,opt)");
  const loading = h.run('loadCompactWindow()'); h.run("setWindowValue('400k')");
  await h.run('pendingRead()'); await loading;
  assert.equal(h.get('window-value').value, '400k'); assert.equal(h.run('windowDirty'), true);
  assert.match(h.get('window-coverage-text').textContent, /项目未检查/);
  h.run("globalThis.fetch = (url, opt) => url === '/api/compact/window' ? new Promise(resolve => { pendingRead = async () => resolve(await realFetch(url,opt)); }) : realFetch(url,opt)");
  const saving = h.run('saveCompactWindow()'); h.run('finishConfirm(true)');
  await new Promise(resolve => setImmediate(resolve));
  h.run("document.getElementById('window-project').value='/next-project'; windowProjectChanged(); setWindowValue('500k')");
  await h.run('pendingRead()'); await saving;
  assert.equal(h.get('window-project').value, '/next-project'); assert.equal(h.get('window-value').value, '500k');
  assert.equal(h.run('windowDirty'), true);
  assert.match(h.get('window-msg').textContent, /项目未检查.*目录已变化.*草稿保留/);
});

test('窗口重新读取确认期间的新值不能丢失，保存期间未完成目录输入不误报保存失败', async () => {
  const h = await harness(); await h.run('loadCompactWindow()');
  h.run("setWindowValue('300k')");
  const count = h.requests.length;
  const loading = h.run('loadCompactWindow()');
  h.run("setWindowValue('400k'); finishConfirm(true)"); await loading;
  assert.equal(h.requests.length, count);
  assert.equal(h.get('window-value').value, '400k'); assert.equal(h.run('windowDirty'), true);
  h.run("globalThis.pendingSave = null; const realFetch = fetch; globalThis.fetch = (url, opt) => url === '/api/compact/window' ? new Promise(resolve => { pendingSave = async () => resolve(await realFetch(url,opt)); }) : realFetch(url,opt)");
  const saving = h.run('saveCompactWindow()'); h.run('finishConfirm(true)');
  await new Promise(resolve => setImmediate(resolve));
  h.run("document.getElementById('window-project').value='unfinished'; windowProjectChanged()");
  await h.run('pendingSave()'); await saving;
  assert.match(h.get('window-msg').textContent, /已保存到所选磁盘文件.*目录已变化/);
  assert.doesNotMatch(h.get('window-msg').textContent, /保存失败/);
  assert.equal(h.get('window-project').value, 'unfinished');
});

test('压缩窗口按绝对项目路径选择层，auto 明确继承并带 revision 保存', async () => {
  const data = fixture(); data.window = { value: 256000, revision: 'window-one',
    layers: [{ scope: 'global', file: '/home/test/.claude/settings.json', exists: true, value: 1000000, env_override: false },
      { scope: 'project', file: '/project/.claude/settings.json', exists: true, value: 256000, env_override: false }],
    configured: { value: 256000, source: 'project' } };
  const h = await harness(data);
  h.run("document.getElementById('window-project').value='/project'; document.getElementById('window-scope').value='project'");
  await h.run('loadCompactWindow()');
  assert.equal(h.get('window-value').value, '256000');
  h.run("setWindowValue('auto')");
  const saving = h.run('saveCompactWindow()');
  assert.match(h.get('confirm-text').textContent, /继承/);
  h.run('finishConfirm(true)'); await saving;
  const req = h.requests.findLast(r => r.url === '/api/compact/window' && r.method === 'POST');
  assert.deepEqual(req.body, { scope: 'project', project: '/project', value: 'auto', expected_revision: 'window-one' });
  assert.match(h.get('window-restart').textContent, /新开会话/);
});

test('压缩窗口拒绝相对路径和越界值，刷新不覆盖未保存草稿', async () => {
  const h = await harness(); await h.run('loadCompactWindow()');
  h.run("document.getElementById('window-project').value='relative'; document.getElementById('window-scope').value='local'");
  await h.run('loadCompactWindow()');
  assert.match(h.get('window-msg').textContent, /绝对路径/);
  h.run("document.getElementById('window-project').value='/project'; document.getElementById('window-scope').value='global'");
  await h.run('loadCompactWindow()');
  h.run("setWindowValue('99999')"); await h.run('saveCompactWindow()');
  assert.equal(h.requests.some(r => r.url === '/api/compact/window' && r.method === 'POST'), false);
  h.run("setWindowValue('300k')"); await h.run('refresh()');
  assert.equal(h.get('window-value').value, '300k');
  assert.equal(h.run('windowDirty'), true);
});

test('窗口读取和保存期间的新输入不丢失，确认期间改值不提交旧值', async () => {
  const h = await harness(); await h.run('loadCompactWindow()');
  h.run("setWindowValue('300k'); globalThis.pendingWindow = null; const originalFetch = fetch; globalThis.fetch = (url, opt) => url === '/api/compact/window' && opt?.method === 'POST' ? new Promise(resolve => { pendingWindow = async () => resolve(await originalFetch(url,opt)); }) : originalFetch(url,opt)");
  const saving = h.run('saveCompactWindow()'); h.run('finishConfirm(true)');
  await new Promise(resolve => setImmediate(resolve));
  h.run("setWindowValue('400k')"); await h.run('pendingWindow()'); await saving;
  assert.equal(h.get('window-value').value, '400k');
  assert.equal(h.run('windowDirty'), true);
  assert.equal(h.requests.findLast(r => r.url === '/api/compact/window' && r.method === 'POST').body.value, 300000);
  const again = h.run('saveCompactWindow()'); h.run("setWindowValue('500k'); finishConfirm(true)"); await again;
  assert.equal(h.requests.filter(r => r.url === '/api/compact/window' && r.method === 'POST').length, 1);
  assert.equal(h.get('window-value').value, '500k');
  assert.match(h.get('window-msg').textContent, /重新确认/);
});

test('项目符号链接经服务端规范化后可保存，异步读取不覆盖后输目录', async () => {
  const h = await harness();
  h.run("document.getElementById('window-project').value='/tmp/window-project'; document.getElementById('window-scope').value='project'");
  await h.run('loadCompactWindow()');
  assert.equal(h.get('window-project').value, '/private/tmp/window-project');
  h.run("setWindowValue('300k')");
  const saving = h.run('saveCompactWindow()'); h.run('finishConfirm(true)'); await saving;
  const posted = h.requests.findLast(r => r.url === '/api/compact/window' && r.method === 'POST');
  assert.equal(posted.body.project, '/private/tmp/window-project');
  assert.equal(posted.body.value, 300000);

  h.run("document.getElementById('window-project').value='/tmp/window-project'; windowProjectChanged(); globalThis.pendingCanonical = null; const realFetch = fetch; globalThis.fetch = (url, opt) => url.startsWith('/api/compact/window?') ? new Promise(resolve => { pendingCanonical = async () => resolve(await realFetch(url,opt)); }) : realFetch(url,opt)");
  const loading = h.run('loadCompactWindow()');
  await new Promise(resolve => setImmediate(resolve));
  h.run("document.getElementById('window-project').value='/tmp/another-project'; windowProjectChanged()");
  await h.run('pendingCanonical()'); await loading;
  assert.equal(h.get('window-project').value, '/tmp/another-project');
});

test('窗口面板事件不污染通用路由草稿，未保存窗口值阻止离页', async () => {
  const data = fixture(); data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: '' }, providers: [data.providers.claude[0]], rules: [] };
  const h = await harness(data); await h.run('loadCompactWindow()');
  h.run("setWindowValue('300k')");
  for (const event of ['input', 'change']) for (const listener of h.get('view-routes').events[event]) {
    listener({ target: h.get('window-value') });
    listener({ target: h.get('window-scope') });
  }
  assert.equal(h.run('routesDirty'), false);
  assert.equal(h.get('save-compact').disabled, false, '窗口草稿不得锁定独立压缩模型控件');
  const beforeUnload = h.windowListeners.get('beforeunload');
  assert.ok(beforeUnload?.length);
  let prevented = false;
  const event = { preventDefault() { prevented = true; }, returnValue: undefined };
  for (const listener of beforeUnload) listener(event);
  assert.equal(prevented, true);
  assert.equal(event.returnValue, '');
});

test('渠道直连开关读取并提交布尔值，不触碰客户端配置', async () => {
  const data = fixture(); data.providers.claude[0].direct = true;
  const h = await harness(data);
  assert.match(h.get('prov-grid').innerHTML, /<span class="tag">直连<\/span>/);
  h.run("openProvider('a1')");
  assert.equal(h.get('m-direct').checked, true);
  h.get('m-direct').checked = false;
  await h.run('saveProvider()');
  assert.equal(h.requests.findLast(r => r.url === '/api/providers/a1' && r.method === 'PUT').body.direct, false);
  h.run('openProvider()');
  assert.equal(h.get('m-direct').checked, false);
  h.get('m-name').value = 'Direct'; h.get('m-base').value = 'https://direct.example';
  h.get('m-direct').checked = true;
  await h.run('saveProvider()');
  assert.equal(h.requests.findLast(r => r.url === '/api/providers' && r.method === 'POST').body.direct, true);
  assert.equal(h.requests.some(r => /^\/api\/(switch|router)\//.test(r.url)), false);
});

test('失败分类筛选独立于状态，清空时同时移除 err_class', async () => {
  const h = await harness();
  h.get('f-errclass').value = 'stream_aborted';
  await h.run('loadLogs()');
  let query = new URL(h.requests.findLast(r => r.url.startsWith('/api/logs?')).url, 'http://localhost').searchParams;
  assert.equal(query.get('err_class'), 'stream_aborted');
  assert.equal(query.has('status'), false);
  h.get('f-status').value = 'err';
  await h.run('loadLogs()');
  query = new URL(h.requests.findLast(r => r.url.startsWith('/api/logs?')).url, 'http://localhost').searchParams;
  assert.equal(query.get('status'), 'err');
  assert.equal(query.get('err_class'), 'stream_aborted');
  h.run('clearFilters()');
  assert.equal(h.get('f-errclass').value, '');
  assert.equal(h.get('f-status').value, '');
});

function slotStatsFixture() {
  return { reqs: 28, ok_rate: 100, inTok: 900, outTok: 90, cache: 7,
    by_slot: {
      subagent: { reqs: 23, in: 12345, out: 678, cache: 91 },
      none: { reqs: 3, in: 10, out: 0, cache: 0 },
      unknown: { reqs: 2, in: 20, out: 3, cache: 1 },
    },
    scope: { source: 'memory', timezone: 'UTC', capacity: 500, since: null, until: null, inclusive: true },
    range: { from: '2026-09-28T23:30:00.000Z', to: '2026-09-29T01:15:00.000Z' },
  };
}
function mockSlotStats(h, stats) {
  h.run(`globalThis.slotStatsResponse = ${JSON.stringify(stats)};
    globalThis.statsFetch = fetch;
    fetch = async (url, options) => url === '/api/stats'
      ? { ok: true, json: async () => structuredClone(slotStatsResponse) } : statsFetch(url, options);`);
}

test('请求日志页分槽表使用真实 stats.by_slot，不从日志、模型别名或当前配置重推', async () => {
  const data = fixture();
  data.stats.by_slot = { wrongStateSlot: { reqs: 999, in: 999, out: 999, cache: 999 } };
  const h = await harness(data), stats = slotStatsFixture();
  stats.by_slot['<img src=x onerror="bad()">'] = { reqs: 1, in: 2, out: 3, cache: 4 };
  stats.by_slot.constructor = { reqs: 5, in: 6, out: 7, cache: 8 };
  mockSlotStats(h, stats);
  h.get('f-app').value = 'codex'; h.get('f-model').value = 'mixr-main';
  await h.run('loadLogs(); loadStats()');
  const rows = h.get('slot-stats-body').innerHTML;
  assert.match(rows, /subagent<\/th><td>23<\/td><td>12345<\/td><td>678<\/td><td>91<\/td>/);
  assert.match(rows, /未命中槽（none）/);
  assert.match(rows, /旧日志未知（unknown）/);
  assert.match(rows, /<th scope="row">constructor<\/th><td>5<\/td>/);
  assert.match(rows, /&lt;img src=x onerror=&quot;bad\(\)&quot;&gt;/);
  assert.doesNotMatch(rows, /<img|wrongStateSlot|mixr-main/);
  assert.equal(h.get('logs-body').innerHTML, '', '空日志列表不能让服务器分槽统计归零');
  assert.equal(h.get('slot-stats-table').hidden, false);
  assert.match(h.get('slot-stats-scope').textContent, /内存.*500.*不是全天.*不是费用.*日志筛选.*独立/);
  assert.match(h.get('slot-stats-scope').textContent, /2026-09-28T23:30:00.000Z.*2026-09-29T01:15:00.000Z.*UTC/);
  assert.match(html, /id="slot-stats-title">分槽用量/);
});

test('分槽统计区分空窗口、字段未提供、陈旧快照和网络失败，不补假零', async () => {
  const h = await harness();
  await h.run('loadStats()');
  assert.match(h.get('slot-stats-status').textContent, /未提供/);
  assert.equal(h.get('slot-stats-table').hidden, true);
  assert.equal(h.get('slot-stats-body').innerHTML, '');
  const stats = slotStatsFixture();
  stats.by_slot.subagent = { reqs: 23, in: 0, out: null };
  mockSlotStats(h, stats); await h.run('loadStats()');
  assert.match(h.get('slot-stats-body').innerHTML, /subagent<\/th><td>23<\/td><td>0<\/td><td>未提供<\/td><td>未提供<\/td>/);
  const rows = h.get('slot-stats-body').innerHTML;
  h.run('delete slotStatsResponse.by_slot'); await h.run('loadStats()');
  assert.equal(h.get('slot-stats-body').innerHTML, rows);
  assert.match(h.get('slot-stats-status').textContent, /未提供.*陈旧.*上次/);
  h.run("fetch = async () => { throw new Error('simulated stats disconnect'); }");
  await h.run('loadStats()');
  assert.equal(h.get('slot-stats-body').innerHTML, rows);
  assert.match(h.get('slot-stats-status').textContent, /读取失败.*陈旧/);
  assert.match(h.get('logs-error').textContent, /统计读取失败/);
  h.run(`fetch = async () => ({ ok: true, json: async () => (${JSON.stringify({ ...slotStatsFixture(), reqs: 0, by_slot: {}, range: { from: null, to: null } })}) });`);
  await h.run('loadStats()');
  assert.equal(h.get('slot-stats-body').innerHTML, '');
  assert.equal(h.get('slot-stats-table').hidden, true);
  assert.match(h.get('slot-stats-status').textContent, /当前内存窗口没有请求/);
  assert.doesNotMatch(h.get('slot-stats-status').textContent, /陈旧/);
  assert.equal(h.get('logs-error').classList.contains('show'), false);
  const firstFail = await harness();
  firstFail.run("fetch = async () => { throw new Error('offline'); }");
  await firstFail.run('loadStats()');
  assert.match(firstFail.get('slot-stats-status').textContent, /读取失败.*尚无/);
  assert.equal(firstFail.get('slot-stats-body').innerHTML, '');
});

test('分槽统计忽略过期异步响应，刷新不更换编辑节点或丢草稿焦点', async () => {
  const data = fixture();
  data.compact = { key_selection_supported: true, revision: 'rev-one', mode: 'single', selection: { provider: 'a1', model: 'claude-special', key_id: '' }, providers: [data.providers.claude[0]], rules: [] };
  const h = await harness(data); mockSlotStats(h, slotStatsFixture());
  h.run("pickCompactModel('__custom__'); setCompactCustom('unfinished-model'); setWindowValue('300k'); routesDraft.rules[0].match = 'unfinished-rule'; markRoutesDirty()");
  const field = h.get('compact-model-custom'); field.value = 'unfinished-model'; field.focus();
  const rules = h.get('rules-box'), writes = rules.htmlWrites;
  h.run('globalThis.pendingStats = []; fetch = () => new Promise(resolve => pendingStats.push(resolve))');
  const first = h.run('loadStats()'), second = h.run('loadStats()');
  h.run('pendingStats[1]({ ok: true, json: async () => slotStatsResponse })'); await second;
  const currentRows = h.get('slot-stats-body').innerHTML;
  h.run('pendingStats[0]({ ok: true, json: async () => ({ reqs: 0 }) })'); await first;
  assert.equal(h.get('slot-stats-body').innerHTML, currentRows);
  assert.doesNotMatch(h.get('slot-stats-status').textContent, /未提供|陈旧/);
  h.run('fetch = statsFetch'); await h.run('refresh()');
  assert.equal(h.get('compact-model-custom'), field);
  assert.equal(h.document.activeElement, field);
  assert.equal(field.value, 'unfinished-model');
  assert.equal(h.get('window-value').value, '300k');
  assert.equal(h.run('routesDraft.rules[0].match'), 'unfinished-rule');
  assert.equal(rules.htmlWrites, writes);
});

test('日志页进入与五秒自动刷新都读取分槽统计，关闭刷新后不请求', async () => {
  const h = await harness(); mockSlotStats(h, slotStatsFixture());
  h.run('document.querySelector(\'nav a[data-view="logs"]\').click()');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(h.get('slot-stats-body').innerHTML, /subagent<\/th><td>23<\/td>/);
  const filter = h.get('f-model'); filter.value = 'unfinished-filter'; filter.focus();
  h.run('slotStatsResponse.by_slot.subagent.reqs = 29');
  h.intervals.get(h.run('logsTimer'))();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(h.get('slot-stats-body').innerHTML, /subagent<\/th><td>29<\/td>/);
  assert.equal(h.document.activeElement, filter);
  assert.equal(filter.value, 'unfinished-filter');
  h.get('logs-auto').checked = false;
  h.run('slotStatsResponse.by_slot.subagent.reqs = 31');
  h.intervals.get(h.run('logsTimer'))();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(h.get('slot-stats-body').innerHTML, /subagent<\/th><td>29<\/td>/);
});

test('五个固定槽无 fable，模型编辑保持备池的部分更新语义', async () => {
  const data = fixture();
  data.slots.claude[0].pool = [{ provider: 'a2', model: 'backup-model' }];
  data.slots.claude[0].strategy = 'priority';
  const h = await harness(data);
  assert.equal(h.run('Object.keys(SLOT_LABELS).length'), 5);
  assert.equal(h.run('SLOT_LABELS.fable'), undefined);
  assert.doesNotMatch(h.get('slots-rows').innerHTML, /mixr-fable/);
  await h.run("setSlot('claude', 'main', 'model', 'new-model')");
  const body = h.requests.findLast(r => r.url === '/api/slots' && r.method === 'PUT').body;
  assert.deepEqual(body, { claude: { main: { provider: 'a1', model: 'new-model' } } });
  assert.deepEqual(data.slots.claude[0].pool, [{ provider: 'a2', model: 'backup-model' }]);
});

test('ZCode is a client over two protocol stores; counts never duplicate the repository', async () => {
  const h = await harness();
  h.run("setApp('zcode'); setZcodeWire('anthropic')");
  assert.equal(h.run('providerGroup()'), 'claude');
  assert.equal(h.run('providers().length'), 2);
  assert.equal(h.get('count-zcode').textContent, 4);
  assert.equal(h.get('metric-providers').textContent, 2);
  assert.equal(h.get('metric-requests').textContent, '12');
  assert.equal(h.get('metric-tokens').textContent, '140');
  for (const wire of ['responses', 'chat']) {
    h.run(`setZcodeWire('${wire}')`);
    assert.equal(h.run('providerGroup()'), 'codex');
    assert.equal(h.run('providers().length'), 2); // No hard filtering by wire.
    assert.equal((h.get('prov-grid').innerHTML.match(/<article /g) || []).length, 2);
  }
  assert.equal(h.run('state.providers.zcode'), undefined);
  h.run("setApp('claude')");
  assert.equal(h.run('providerGroup()'), 'claude');
});

test('provider search combines name, URL, models, slots and enabled-state filters', async () => {
  const h = await harness();
  const search = (query, filter = 'all') => {
    h.get('provider-search').value = query; h.get('provider-filter').value = filter; h.run('renderProviders()');
    return (h.get('prov-grid').innerHTML.match(/<article /g) || []).length;
  };
  for (const query of ['ALPHA', 'anthropic.example', 'CLAUDE-SPECIAL', 'slot-model']) assert.equal(search(query), 1);
  assert.equal(search('claude', 'enabled'), 1);
  assert.equal(search('claude', 'disabled'), 1);
  assert.equal(search('ALPHA', 'disabled'), 0);
  assert.equal(h.get('prov-empty').hidden, false);
  h.get('empty-action').onclick();
  assert.equal(h.get('provider-search').value, '');
  assert.equal(h.get('provider-filter').value, 'all');
  h.run("setApp('zcode'); setZcodeWire('chat')");
  assert.equal(search('gpt-test'), 1);
  assert.equal(search('missing-model'), 0);
});

test('多 Key 弹窗:老式单 Key 渠道预置「账号1」,顶栏那行不再覆盖生效 Key', async () => {
  const data = fixture();
  // 服务端 publicProvider 会把"只有 api_key"的老渠道合成一条固定 id 的「账号1」,夹具照这个形状给
  data.providers.claude[0] = { ...data.providers.claude[0], has_key: true, key_masked: 'sk-leg…0001',
    keys: [{ id: 'klegacy', label: '账号1', key_masked: 'sk-leg…0001' }], active_key: 'klegacy' };
  const h = await harness(data);
  assert.match(h.get('prov-grid').innerHTML, /<select class="keypick"/);   // 卡片上有可点的账号下拉
  assert.match(h.get('prov-grid').innerHTML, /账号1/);

  h.run("openProvider('a1')");
  assert.equal(h.run('keyDraft.length'), 1);            // 不是空白清单:老 Key 看得见、留得住
  assert.equal(h.run('keyDraft[0].id'), 'klegacy');
  assert.match(h.get('m-key-hint').textContent, /清单/);

  h.run('addKeyDraft()');
  h.run("keyDraft[1].label = '账号2'; keyDraft[1].key = 'sk-second-0002'");
  h.get('m-key').value = '';                            // 顶栏那个单行 API Key 留空
  await h.run('saveProvider()');
  const put = h.requests.findLast(r => r.method === 'PUT' && r.url === '/api/providers/a1');
  assert.equal(put.body.api_key, '', '有清单时顶栏那把不参与保存,免得覆盖生效 Key');
  assert.deepEqual(put.body.keys, [
    { id: 'klegacy', label: '账号1', key: '' },         // 留空=不改,由服务端解析回原 Key
    { id: '', label: '账号2', key: 'sk-second-0002' },
  ]);
});

test('ZCode create/edit saves use the selected protocol group, including chat default', async () => {
  const h = await harness();
  for (const [wire, group] of [['anthropic', 'claude'], ['responses', 'codex'], ['chat', 'codex']]) {
    h.run(`setApp('zcode'); setZcodeWire('${wire}'); openProvider()`);
    h.get('m-name').value = 'New channel'; h.get('m-base').value = 'https://new.example/v1'; h.get('m-model').value = 'model-a';
    await h.run('saveProvider()');
    const req = h.requests.filter(r => r.method === 'POST' && r.url === '/api/providers').at(-1);
    assert.equal(req.body.app, group);
    if (group === 'codex') assert.equal(req.body.wire_api, wire);
    assert.equal(h.get('workspace').inert, false);
  }
  h.run("setZcodeWire('chat'); openProvider('o1')");
  assert.equal(h.get('m-wire').value, 'responses'); // Preserve actual channel protocol when editing.
  await h.run('saveProvider()');
  const edited = h.requests.findLast(r => r.method === 'PUT' && r.url === '/api/providers/o1');
  assert.equal(edited.body.app, 'codex');
  assert.equal(edited.body.wire_api, 'responses');
  assert.equal(h.requests.some(r => r.body?.app === 'zcode'), false);
});

test('ZCode switch sends app=zcode; router sends the chosen wire; other clients preserve empty bodies', async () => {
  const h = await harness();
  h.run("setApp('zcode'); setZcodeWire('responses')");
  await h.confirm("switchProvider('o1')");
  assert.deepEqual(h.requests.findLast(r => r.url === '/api/switch/o1').body, { app: 'zcode' });
  h.run("setZcodeWire('chat')");
  await h.confirm('switchRouterMode()');
  assert.deepEqual(h.requests.findLast(r => r.url === '/api/router/zcode').body, { wire_api: 'chat' });
  assert.equal(h.run("routerBase('zcode')"), h.data.router.zcode_base);
  delete h.data.router.zcode_base; await h.run('refresh()');
  assert.equal(h.run("routerBase('zcode')"), h.data.router.url);
  h.run("setApp('claude')");
  await h.confirm("switchProvider('a1')");
  assert.equal(h.requests.findLast(r => r.url === '/api/switch/a1').body, undefined);
  h.run("setApp('codex')"); await h.confirm('switchRouterMode()');
  assert.equal(h.requests.findLast(r => r.url === '/api/router/codex').body, undefined);
});

test('Codex slot apply requires main/reviewer and posts only to Codex', async () => {
  const h = await harness();
  h.run("setApp('codex')");
  assert.equal(h.get('slots-apply').hidden, false);
  await h.run('applySlotsClaude()');
  assert.equal(h.requests.some(r => r.method === 'POST'), false);
  h.data.slots.codex = ['main', 'reviewer'].map(name => ({
    name, alias: 'mixr-' + name, provider: 'o1', provider_name: 'Beta', enabled: true, model: 'gpt-test',
  }));
  await h.run('refresh()');
  await h.confirm('applySlotsClaude()');
  assert.deepEqual(h.requests.findLast(r => r.url === '/api/router/codex').body, { slots: true });
  assert.equal(h.requests.some(r => r.method === 'POST' && r.url === '/api/router/claude'), false);
});

test('old backend cannot receive ZCode write requests that might target another client', async () => {
  const data = fixture(); delete data.current.zcode; delete data.live.zcode;
  const h = await harness(data);
  h.run("setApp('zcode')");
  assert.equal(h.get('btn-router').disabled, true);
  await h.run("switchProvider('a1')"); await h.run('switchRouterMode()');
  assert.equal(h.requests.some(r => r.method === 'POST'), false);
});

test('polling preserves route DOM identity, focus, drafts, and unsaved values across views', async () => {
  const h = await harness();
  h.run("view = 'routes'");
  const input = h.get('rule-0-match'), rules = h.get('rules-box'), defaults = h.get('def-box');
  input.focus(); input.value = 'unfinished, draft';
  h.run("routesDraft.rules[0].match = 'unfinished, draft'; markRoutesDirty()");
  const before = [rules.htmlWrites, defaults.htmlWrites];
  h.data.routes.rules[0].match = 'external-update';
  for (let n = 0; n < 3; n++) await h.run('refresh()');
  assert.deepEqual([rules.htmlWrites, defaults.htmlWrites], before);
  assert.equal(h.get('rule-0-match'), input);
  assert.equal(h.document.activeElement, input);
  assert.equal(input.value, 'unfinished, draft');
  assert.equal(h.run('routesDraft.rules[0].match'), 'unfinished, draft');
  assert.equal(h.run('routesDirty'), true);
  h.run("view = 'providers'"); await h.run('refresh()'); h.run("view = 'routes'"); await h.run('refresh()');
  assert.deepEqual([rules.htmlWrites, defaults.htmlWrites], before);
  await h.confirm('reloadRoutes()');
  assert.equal(h.run('routesDraft.rules[0].match'), 'external-update');
  assert.equal(h.run('routesDirty'), false);
});

test('disconnect leaves a labelled stale snapshot, not a green online state, then recovers', async () => {
  const h = await harness();
  assert.equal(h.document.body.dataset.connection, 'online');
  assert.equal(h.run('online'), true);
  const before = h.get('metric-requests').textContent;
  h.disconnect(); await h.run('refresh()');
  assert.equal(h.document.body.dataset.connection, 'offline');
  assert.equal(h.run('online'), false);
  assert.equal(h.get('connection-banner').classList.contains('show'), true);
  assert.equal(h.get('btn-router').disabled, true);
  assert.equal(h.get('metric-requests').textContent, before);
  assert.equal(h.get('liveinfo').innerHTML.includes('mode-card selected'), false);
  const writes = h.requests.filter(r => r.method !== 'GET').length;
  await h.run("switchProvider('a1')");
  assert.equal(h.requests.filter(r => r.method !== 'GET').length, writes);
  h.disconnect(false); h.data.stats.reqs = 20; await h.run('refresh()');
  assert.equal(h.get('metric-requests').textContent, '20');
  assert.equal(h.document.body.dataset.connection, 'online');
  assert.equal(h.get('connection-banner').classList.contains('show'), false);
});

test('dialog traps Tab in both directions, Escape cancels and returns focus, tabs support arrows', async () => {
  const h = await harness();
  const opener = h.get('new-provider'); opener.focus(); h.run('openProvider()');
  assert.equal(h.get('workspace').inert, true);
  assert.equal(h.document.activeElement, h.get('m-name'));
  const keydown = key => {
    let prevented = false;
    for (const listener of h.listeners.get('keydown')) listener({ ...key, preventDefault() { prevented = true; } });
    return prevented;
  };
  assert.equal(keydown({ key: 'Tab', shiftKey: true }), true);
  assert.equal(h.document.activeElement, h.get('save-provider'));
  assert.equal(keydown({ key: 'Tab', shiftKey: false }), true);
  assert.equal(h.document.activeElement, h.get('m-name'));
  keydown({ key: 'Escape' });
  assert.equal(h.document.activeElement, opener);
  assert.equal(h.get('workspace').inert, false);
  const confirmation = h.run("askConfirm('Delete', 'Are you sure?')");
  keydown({ key: 'Escape' }); assert.equal(await confirmation, false);
  h.tabs.events.keydown[0]({ key: 'End', preventDefault() {} });
  assert.equal(h.run('curApp'), 'zcode');
  assert.equal(h.get('tab-zcode').getAttribute('aria-selected'), 'true');
  assert.equal(h.document.activeElement, h.get('tab-zcode'));
});

test('Codex main/reviewer selectors are always visible and save independently', async () => {
  const data = fixture();
  data.slots.codex = ['main', 'reviewer'].map(name => ({
    name, alias: 'mixr-' + name, provider: 'o1', provider_name: 'Beta', enabled: true, model: 'gpt-test',
  }));
  const h = await harness(data);
  h.run("setApp('codex')");
  assert.equal(h.get('codex-models').hidden, false);
  assert.match(h.get('codex-model-fields').innerHTML, /main · 主模型/);
  assert.match(h.get('codex-model-fields').innerHTML, /reviewer · 审查模型/);
  assert.doesNotMatch(h.get('slots-rows').innerHTML, /setSlot\('codex','main'/);
  await h.run("switchCodexModel('reviewer','o1')");
  assert.deepEqual(h.requests.findLast(r => r.url === '/api/slots' && r.method === 'PUT').body,
    { codex: { reviewer: { provider: 'o1' } } });
  const count = h.requests.length;
  await h.run("switchCodexModel('main','o2')");
  assert.equal(h.requests.length, count, 'disabled providers cannot be selected');
  h.run("setApp('claude')");
  assert.equal(h.get('codex-models').hidden, true);
});

test('provider overview resolves configured slots without claiming a live request result', async () => {
  const data = fixture();
  data.live.codex = { router: true, model: 'mixr-main', base_url: 'http://127.0.0.1:8787/v1', match: true };
  data.slots.codex = [{ name: 'main', alias: 'mixr-main', provider_name: 'Chosen upstream', model: 'chosen-model' }];
  const h = await harness(data);
  h.run("setApp('codex')");
  assert.match(h.get('liveinfo').innerHTML, /Chosen upstream/);
  assert.match(h.get('liveinfo').innerHTML, /chosen-model/);
  assert.match(h.get('liveinfo').innerHTML, /配置供应商/);
  h.run("connectionExpanded.codex = true; renderProviders()");
  assert.match(h.get('liveinfo').innerHTML, /connection-details" open/);
  assert.match(html, /<div class="panel" id="slots-panel" hidden>/);
  h.run("setApp('claude')");
  assert.equal(h.run('document.body.dataset.client'), 'claude');
  assert.equal(h.get('providers-title').textContent, '渠道管理');
  assert.equal(h.get('providers-subtitle').hidden, false);
  assert.doesNotMatch(h.get('liveinfo').innerHTML, /current-config|connection-details/);
  assert.equal(h.get('slots-panel').hidden, false);
  assert.match(h.get('slots-rows').innerHTML, /setSlot\('claude','main'/);
});

test('live configuration mismatch never labels the stored provider as the actual direct upstream', async () => {
  const data = fixture();
  data.live.claude = { base_url: 'https://external.example', provider: 'External provider', match: false, router: false };
  const h = await harness(data);
  const direct = h.get('liveinfo').innerHTML.split('</article>')[0];
  assert.equal(direct.includes('External provider'), true);
  assert.equal(direct.includes('Alpha'), false);
  assert.equal(h.get('drift-banner').classList.contains('show'), true);
  data.live.claude.error = 'invalid config'; await h.run('refresh()');
  assert.equal(h.get('liveinfo').innerHTML.includes('mode-card selected'), false);
  assert.equal(h.get('drift-text').textContent.includes('invalid config'), true);
});

test('generated handlers compile safely for quotes, apostrophes, and HTML in provider identifiers', async () => {
  const data = fixture(); data.providers.claude[0].id = `a'"<&`; data.providers.claude[0].name = '<script>bad()</script>';
  const h = await harness(data);
  const decode = s => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  for (const fragment of [html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ''), h.get('prov-grid').innerHTML, h.get('rules-box').innerHTML, h.get('def-box').innerHTML]) {
    for (const match of fragment.matchAll(/\bon(?:click|input|change|submit)="([^"]*)"/g)) new vm.Script(`(function(event){${decode(match[1])}})`);
  }
  assert.equal(h.get('prov-grid').innerHTML.includes('<script>bad()'), false);
  assert.equal(h.get('prov-grid').innerHTML.includes('&lt;script&gt;bad()'), true);
});

test('槽位落点模型是下拉:渠道模型列全可选,换渠道当场换清单,未登记的模型名走「自定义模型…」', async () => {
  const h = await harness();
  h.run("setApp('claude')");
  const before = h.get('slots-rows').innerHTML;
  // 必须是 select:datalist 会被 Chromium 按输入框已有内容过滤,填了值就只剩一个候选,等于没法挑
  assert.match(before, /<select aria-label="main 槽模型" onchange="onSlotModelPick\('claude','main',this\.value\)">/);
  assert.match(before, /<option value="claude-special" selected>claude-special<\/option>/);
  assert.match(before, /<option value="__custom__">自定义模型…<\/option>/);
  assert.doesNotMatch(before, /claude-old/);
  // 用户刚在渠道 select 里选完新渠道,焦点还停在槽位表内:轮询守卫本会跳过重绘,用户提交的改动必须绕过它
  h.run("globalThis.__sel = new document.body.constructor('f', 'select'); __sel.setAttribute('aria-label', 'main 槽渠道'); __sel.parentElement = document.getElementById('slots-rows'); __sel.focus();");
  assert.equal(h.document.activeElement.getAttribute('aria-label'), 'main 槽渠道');
  await h.run("setSlot('claude', 'main', 'provider', 'a2')");
  const after = h.get('slots-rows').innerHTML;
  assert.match(after, /value="a2"/);
  assert.match(after, /<option value="claude-old" selected>claude-old<\/option>/);  // 落点模型跟着新渠道的清单走
  assert.doesNotMatch(after, /claude-special/);
  assert.match(after, /<select aria-label="subagent 槽模型" disabled><option>（先选渠道）<\/option><\/select>/);
  // 渠道清单里没有的模型名:选「自定义模型…」切输入框后照样能提交
  // (夹具的 /api/state 是静态的,refresh 会把槽位表还原成初始值,所以这里只断言提交内容)
  h.run("onSlotModelPick('claude','main','__custom__')");
  assert.match(h.get('slots-rows').innerHTML, /<input type="text" aria-label="main 槽模型" list="slot-models-main" value="claude-special"/);
  h.run("slotModelKey({ key: 'Escape', target: {} }, 'claude', 'main')");
  assert.equal(h.run('slotModelEdit.claude'), null);
  assert.match(h.get('slots-rows').innerHTML, /<select aria-label="main 槽模型"/, 'Esc 退出输入框,回到下拉');
  h.run("onSlotModelPick('claude','main','__custom__')");
  await h.run("slotModelKey({ key: 'Enter', preventDefault() {}, target: { value: 'brand-new-model' } }, 'claude', 'main')");
  const put = h.requests.findLast(r => r.method === 'PUT' && r.url === '/api/slots');
  assert.equal(put.body.claude.main.model, 'brand-new-model');
  assert.equal(typeof put.body.claude.main.provider, 'string');
  assert.equal(h.run('slotModelEdit.claude'), null, '提交后回到下拉,不再停在输入框');
  // 失焦提交不依赖 change 事件:值变了才提交,没变就只清标记,不写盘
  const putCount = () => h.requests.filter(r => r.method === 'PUT' && r.url === '/api/slots').length;
  const putBefore = putCount();
  h.run("onSlotModelPick('claude','main','__custom__')");
  h.run("endSlotModelEdit('claude','main', slotModelEdit.claude.value)");        // 原样失焦
  assert.equal(putCount(), putBefore, '没改就不写盘');
  h.run("onSlotModelPick('claude','main','__custom__')");
  await h.run("endSlotModelEdit('claude','main','second-new-model')");
  assert.equal(h.requests.findLast(r => r.method === 'PUT' && r.url === '/api/slots').body.claude.main.model, 'second-new-model');
});

test('渠道弹窗:模型列表按行编辑,下拉是本组登记过的模型名,没登记的可手写;不写渠道级槽位', async () => {
  const h = await harness();
  assert.doesNotMatch(html, /id="m-slot-/);              // 弹窗里那条「模型映射」整体去掉
  assert.doesNotMatch(html, /id="m-models"/);            // 单行逗号文本框也换成行式清单了
  h.run("setApp('claude'); openProvider('a1')");
  const rows = () => h.get('m-models-list').innerHTML;
  assert.match(rows(), /<select aria-label="模型1" onchange="pickModelDraft\(0,this\.value\)">/);
  assert.match(rows(), /<option value="claude-special" selected>claude-special<\/option>/);  // 这条渠道自己的模型
  assert.match(rows(), /<option value="claude-old" >claude-old<\/option>/);                  // 本组别的渠道登记过的模型
  assert.match(rows(), /<option value="__custom__">自定义模型…<\/option>/);
  assert.match(rows(), /<datalist id="model-candidates">/);
  // 新行默认「（选模型）」,不自作主张填第一个
  h.run('addModelDraft()');
  assert.match(rows(), /<select aria-label="模型2" onchange="pickModelDraft\(1,this\.value\)"><option value="" selected>（选模型）<\/option>/);
  // 没登记过的模型名:选「自定义模型…」把这一行切成输入框再写
  h.run("pickModelDraft(1,'__custom__')");
  assert.match(rows(), /<input type="text" aria-label="模型2" value=""/);
  h.run("endModelEdit(1, ' brand-new-model ')");
  assert.equal(h.run('modelDraft[1].value'), 'brand-new-model', '手写的名字去掉两端空格存进草稿');
  assert.equal(h.run("modelCandidates.includes('brand-new-model')"), true, '手写过的名字并进下拉候选');
  h.run("addModelDraft(); pickModelDraft(2,'claude-special')");                              // 重复项
  await h.run('saveProvider()');
  const put = h.requests.findLast(r => r.method === 'PUT' && r.url === '/api/providers/a1');
  assert.deepEqual(put.body.models, ['claude-special', 'brand-new-model'], '按行序提交、去重、丢掉空行');
  assert.equal(put.body.slots, undefined, '渠道级槽位不再由弹窗改写');
  h.run("removeModelDraft(1)");
  assert.doesNotMatch(rows(), /brand-new-model/);
});

test('路由绑了已删除的渠道时,控制台要把那个幽灵摆出来,而不是显示成"未绑定"', async () => {
  // 渠道被删了,规则里还留着它的 id(routes.json 手改或从旧备份恢复就会这样)。
  // 以前这个 id 不在下拉列表里,浏览器默认显示第一项"未绑定",可草稿里仍是那个幽灵 id:
  // 界面说没绑定、保存时又原样传回去,用户看不出是哪条规则出了问题——服务端现在会拒,
  // 报的正是他界面上根本找不到的那个 id。
  const ghost = 'pmu48wblh75h6';
  const d = fixture();
  d.routes.rules = [
    { id: 'rghost', match: 'kimi-k3', provider: ghost, model: '', pool: [], strategy: 'round_robin', priority: 0, app: '', when: {}, enabled: true },
    { id: 'rpool', match: 'pooled', provider: '', pool: [{ provider: ghost }, { provider: 'a1' }], strategy: 'round_robin', priority: 0, app: '', when: {}, enabled: true },
  ];
  const h = await harness(d);
  const box = () => h.get('rules-box').innerHTML;

  assert.match(box(), /渠道已删除/, '单选目标里的幽灵要显式摆出来');
  assert.match(box(), new RegExp(ghost), '要把那个 id 露出来,用户才知道是哪个');
  assert.match(box(), /⚠/, '要有醒目标记');
  // 池里的幽灵成员同理,而且必须能摘掉(否则保存永远被拒、用户无路可走)
  assert.match(box(), /移除/, '池里的幽灵成员要能一键移除');
  h.run(`dropPoolMember(1, ${JSON.stringify(ghost)})`);
  assert.equal(h.run('routesDraft.rules[1].pool.length'), 1, '移除后池里只剩真渠道');
  assert.equal(h.run('routesDraft.rules[1].pool[0].provider'), 'a1');
  // 只有第 2 条规则(池)被摘干净;第 1 条规则的单选目标仍指着幽灵,它的标记该留着
  assert.equal((box().match(/渠道已删除（/g) || []).length, 1, '移除后池里不该再有幽灵项');
  assert.match(box(), /目标渠道<select[^>]*><option value="">未绑定<\/option><option value="pmu48wblh75h6" selected>⚠ 渠道已删除/,
    '第 1 条规则的单选幽灵仍在(它本来就该在,等用户自己改选)');
});

test('写入配置带回的备份池轮换:并进同一条提示显示,且用 warn 样式(不是 ok,也不是 err)', async () => {
  // 服务端在备份池满时会把"这一份顶掉了谁"塞进响应体(mixrouter.js 的 backupWithWatch)。
  // 前端要做对两件事:把那句话**显示出来**,以及别把基调定错——配置确实写成功了,用 err 会
  // 让人以为失败,用 ok 又会盖掉"有东西被清出池了"。同一个 #toast 只能显示一条,所以并进去。
  const h = await harness();
  const warn = '保留池已满(5/5):本次备份将顶掉 1 份 —— settings.json.bak-mixui-20260101-000000-000-abcd。';
  h.run(`api = async () => ({ ok: true, app: 'claude', live: {}, warnings: [${JSON.stringify(warn)}] })`);
  await h.confirm("switchProvider('a1')");
  const t = h.get('toast');
  assert.equal(t.className, 'warn', '基调必须是 warn:成功但有轮换');
  assert.ok(t.textContent.includes(warn), `轮换那句必须露面;实得 ${JSON.stringify(t.textContent)}`);
  assert.ok(t.textContent.includes('已写入'), '成功那句不能被顶掉(同一条提示里两句并存)');
});

test('没有备份池轮换时保持原样:ok 基调,提示里不出现"顶掉"字样', async () => {
  const h = await harness();
  await h.confirm("switchProvider('a1')");
  const t = h.get('toast');
  assert.equal(t.className, 'ok', '没有轮换就是普通成功');
  assert.ok(!t.textContent.includes('顶掉'), '不许无中生有一条轮换提示');
});

// ---------------------------------------------------------------- 渠道库备份轮换的出口
// 渠道库(providers.json)只留 5 份备份,而**每次保存渠道都写一次库** —— 池满之后每一次
// 保存都在顶掉最老的那一份。服务端把这件事放进响应体的 warnings(mixrouter.js 的
// drainStoreWarnings),前端要做的是**把它显示出来**并保持成功基调。
// 这四条钉的是四扇不同的门:保存、切换生效 Key、启停、删除。少接一扇,用户在那扇门上
// 就还是"看着一切正常,备份却在悄悄少"。

const ROTATION_WARN = '本次备份将顶掉 1 份 —— providers.json.bak-mixui-20260101-000000-000-abcd。';

test('保存渠道带回备份轮换:并进同一条提示、warn 基调,且不报"失败"', async () => {
  const h = await harness();
  // 覆写 fetch:只要打到写渠道库的接口,就把轮换预警放进响应体(与真实服务端同形)。
  h.run(`__realFetch = fetch; fetch = async (url, options = {}) => {
    const res = await __realFetch(url, options);
    if (String(url).startsWith('/api/providers')) {
      const body = await res.json();
      return { ok: true, json: async () => ({ ...body, warnings: [${JSON.stringify(ROTATION_WARN)}] }) };
    }
    return res;
  }`);
  h.run("openProvider('a1')");
  await h.run('saveProvider()');
  const t = h.get('toast');
  assert.equal(t.className, 'warn', '保存成功但有轮换 —— 既不是 err(会以为失败)也不是 ok(会盖掉那句话)');
  assert.ok(t.textContent.includes(ROTATION_WARN), `轮换那句必须露面;实得 ${JSON.stringify(t.textContent)}`);
  assert.ok(t.textContent.includes('渠道已保存'), '成功那句不能被顶掉');
});

test('切换生效 Key / 启停 / 删除:三扇门都要带出备份轮换', async () => {
  for (const [code, okWord] of [
    ["setActiveKey('a1','k1')", '已切换生效 Key'],
    ["toggleProvider('a1')", '渠道状态已更新'],
    ["delProvider('a1')", '渠道已删除'],
  ]) {
    const h = await harness();
    h.run(`__realFetch = fetch; fetch = async (url, options = {}) => {
      const res = await __realFetch(url, options);
      if (String(url).startsWith('/api/providers')) {
        const body = await res.json();
        return { ok: true, json: async () => ({ ...body, warnings: [${JSON.stringify(ROTATION_WARN)}] }) };
      }
      return res;
    }`);
    await h.confirm(code);
    const t = h.get('toast');
    assert.equal(t.className, 'warn', `${code}: 基调必须是 warn`);
    assert.ok(t.textContent.includes(ROTATION_WARN), `${code}: 轮换那句必须露面;实得 ${JSON.stringify(t.textContent)}`);
    assert.ok(t.textContent.includes(okWord), `${code}: 成功那句不能被顶掉`);
  }
});

test('渠道接口不带 warnings 时保持 ok 基调(不能变成每次保存都喊一句)', async () => {
  const h = await harness();
  h.run("openProvider('a1')");
  await h.run('saveProvider()');
  const t = h.get('toast');
  assert.equal(t.className, 'ok');
  assert.ok(!t.textContent.includes('顶掉'), '不许无中生有一条轮换提示');
});

test('「应用槽位到客户端」带回备份轮换:并进同一条提示,且不报"失败"', async () => {
  // 这一扇门走的是 POST /api/router/claude,而那条路径的 warnings 里除了客户端配置那份,
  // 还并着**渠道库**那份(configureClaudeSplit 的 drainStoreWarnings)。此前这里用的是裸
  // toast(),服务端辛苦带回来的轮换提示到这一扇门就断了 —— 而它恰好是最常点的那一个按钮。
  const h = await harness();
  h.run(`__realFetch = fetch; fetch = async (url, options = {}) => {
    const res = await __realFetch(url, options);
    if (String(url).startsWith('/api/router/')) {
      const body = await res.json();
      return { ok: true, json: async () => ({ ...body, warnings: [${JSON.stringify(ROTATION_WARN)}] }) };
    }
    return res;
  }`);
  await h.confirm('applySlotsClaude()');
  const t = h.get('toast');
  assert.equal(t.className, 'warn', '应用成功但有轮换 —— 既不是 err(会以为失败)也不是 ok(会盖掉那句话)');
  assert.ok(t.textContent.includes(ROTATION_WARN), `轮换那句必须露面;实得 ${JSON.stringify(t.textContent)}`);
  assert.ok(t.textContent.includes('槽位 env 已写入'), '成功那句不能被顶掉');
});
