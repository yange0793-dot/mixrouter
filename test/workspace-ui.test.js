'use strict';
// 外壳模块(public/js/workspace.js)的独立回归。
//
// 不启浏览器、不联网、不读真实客户端配置:用一个刻意做小的 DOM/fetch 边界跑真实源码,
// 钉住四件容易静默坏掉的事——
//   · 偏好恢复与初始优先级(URL > 保存的视图 > 概览)
//   · 存储被拒(隐私模式)时整页照常工作
//   · hash 深链与前进/后退,且自身写 hash 不会递归
//   · 主题选择与快速跳转的纯行为(含 activeDialog 保护)
// 这里不重复测 app.js 的渲染:那是 ui.test.js / session-activity-ui.test.js 的范围。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../public/js/workspace.js'), 'utf8');
const INDEX = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const APP = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');

class ClassList {
  constructor() { this.items = new Set(); }
  add(...names) { for (const name of names) this.items.add(name); }
  remove(...names) { for (const name of names) this.items.delete(name); }
  toggle(name, force) {
    const on = force === undefined ? !this.items.has(name) : !!force;
    if (on) this.items.add(name); else this.items.delete(name);
    return on;
  }
  contains(name) { return this.items.has(name); }
}

class Element {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.id = '';
    this.className = '';
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.classList = new ClassList();
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this.hidden = false;
    this.value = '';
    this.textContent = '';
    this.open = false;
    this.isConnected = true;
    this.inert = false;
    this.ownerDocument = null;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = String(value);
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[key] = String(value);
    }
  }
  getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; }
  hasAttribute(name) { return Object.hasOwn(this.attributes, name); }
  removeAttribute(name) {
    delete this.attributes[name];
    if (name === 'class') this.className = '';
  }
  appendChild(child) {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, reference) {
    if (child.parentElement) child.parentElement.removeChild(child);
    const index = reference ? this.children.indexOf(reference) : -1;
    if (index >= 0) this.children.splice(index, 0, child);
    else this.children.push(child);
    child.parentElement = this;
    return child;
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentElement = null;
    return child;
  }
  get firstChild() { return this.children[0] || null; }
  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(callback);
  }
  removeEventListener(type, callback) {
    const list = this.listeners.get(type) || [];
    const index = list.indexOf(callback);
    if (index >= 0) list.splice(index, 1);
  }
  emit(type, event = {}) {
    const payload = {
      type,
      target: this,
      defaultPrevented: false,
      propagStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagStopped = true; },
      ...event,
    };
    for (const callback of this.listeners.get(type) || []) callback(payload);
    return payload;
  }
  click() { return this.emit('click'); }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  contains(node) {
    for (let current = node; current; current = current.parentElement) {
      if (current === this) return true;
    }
    return false;
  }
  querySelectorAll() { return []; }
  scrollIntoView() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
}

function storageFrom(seed = {}) {
  const map = new Map(Object.entries(seed).map(([key, value]) => [key, String(value)]));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    dump: () => Object.fromEntries(map),
  };
}

function setup(options = {}) {
  const elements = new Map();
  const VIEW_NAMES = ['overview', 'providers', 'compact', 'sessions', 'usage', 'diagnostics', 'settings'];
  // 侧栏真实结构:六个普通视图入口 + 两个客户端入口(都指向 providers,靠 data-app 区分)。
  const navLinks = VIEW_NAMES.filter(view => view !== 'providers')
    .map(view => { const link = new Element('a'); link.dataset.view = view; return link; });
  for (const app of ['claude', 'codex']) {
    const link = new Element('a');
    link.dataset.view = 'providers';
    link.dataset.app = app;
    navLinks.push(link);
  }

  const doc = {
    readyState: 'loading',
    documentElement: new Element('html'),
    body: new Element('body'),
    activeElement: null,
    title: 'Mixrouter 控制台',
    listeners: new Map(),
    getElementById: id => elements.get(id) || null,
    querySelector: selector => (selector === '.skip-link' ? elements.get('skip-link') || null : null),
    createElement: tag => {
      const element = new Element(tag);
      element.ownerDocument = doc;
      return element;
    },
    querySelectorAll: selector => (selector === 'nav a' ? navLinks : []),
    addEventListener(type, callback) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(callback);
    },
    emit(type, event = {}) {
      const payload = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event };
      for (const callback of this.listeners.get(type) || []) callback(payload);
      return payload;
    },
  };
  doc.documentElement.ownerDocument = doc;
  doc.body.ownerDocument = doc;
  for (const link of navLinks) link.ownerDocument = doc;
  doc.activeElement = doc.body;

  const add = (id, tag = 'div', props = {}) => {
    const element = new Element(tag);
    element.id = id;
    element.ownerDocument = doc;
    Object.assign(element, props);
    elements.set(id, element);
    return element;
  };

  add('main', 'main');
  add('skip-link', 'a');
  add('sidebar', 'aside');
  add('sidebar-toggle', 'button');
  // 桌面端收起按钮:只在 ≥861px 显示,页面上在品牌行右端。
  add('sidebar-collapse', 'button');
  add('sidebar-backdrop', 'div', { hidden: true });
  add('quick-nav-open', 'button');
  add('quick-nav-kbd', 'kbd');
  add('quick-nav-mask', 'dialog', { hidden: true });
  add('quick-nav-input', 'input');
  add('quick-nav-list', 'div');
  add('quick-nav-empty', 'p', { hidden: true });
  add('theme-select', 'select', { value: 'system' });
  add('breadcrumb-view', 'span');
  add('topbar-page-actions', 'div');
  add('topbar-view-icon', 'span');
  add('refresh-btn', 'button');

  // 每个视图一个 <section>;除概览外都带 .head > .actions,用来验证顶栏搬运与归位。
  const sections = new Map();
  for (const view of VIEW_NAMES) {
    const section = add('view-' + view, 'section');
    const head = new Element('div');
    head.classList.add('head');
    section.appendChild(head);
    const title = new Element('div');
    head.appendChild(title);
    const h1 = new Element('h1');
    title.appendChild(h1);
    let actions = null;
    if (view !== 'overview') {
      actions = new Element('div');
      actions.classList.add('actions');
      head.appendChild(actions);
    }
    sections.set(view, { section, head, title, h1, actions });
  }

  const storage = options.denyStorage ? null : storageFrom(options.storage);

  // 历史模型照浏览器来:
  //   · `location.hash = x` 压一条新记录并触发 hashchange;
  //   · history.replaceState 改写当前记录,**不**触发事件,也不增加条数;
  //   · goBack 只移动游标,再发 popstate/hashchange。
  // 这三条是"非法 hash 不该污染历史""后退回到裸 #providers"这些断言的唯一可信来源。
  const entries = [options.hash || ''];
  let cursor = 0;
  const replaceCalls = [];
  const pushCalls = [];
  let rawHash = entries[0];
  let hashListener = () => {};
  const location = {
    get hash() { return rawHash; },
    set hash(value) {
      const next = String(value).startsWith('#') ? String(value) : '#' + value;
      if (next === rawHash) return;
      rawHash = next;
      entries.splice(cursor + 1);
      entries.push(next);
      cursor = entries.length - 1;
      pushCalls.push(next);
      hashListener();
    },
    pathname: '/',
    search: '',
  };
  const windowListeners = new Map();
  const history = {
    replaceState(state, title, url) {
      const next = String(url).startsWith('#') ? String(url) : '#' + url;
      replaceCalls.push(next);
      rawHash = next;
      entries[cursor] = next;
    },
  };
  const goBack = () => {
    if (cursor === 0) return false;
    cursor -= 1;
    rawHash = entries[cursor];
    window.emit('popstate', {});
    hashListener();
    return true;
  };

  const showCalls = [];
  const appCalls = [];
  const window = {
    location,
    history,
    // 窄屏判定:外壳用它决定抽屉收着时是否把侧栏 inert 掉。
    matchMedia: query => ({ matches: options.mobile === true && /max-width/.test(query), media: query, addEventListener() {} }),
    addEventListener(type, callback) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(callback);
    },
    emit(type, event = {}) {
      for (const callback of windowListeners.get(type) || []) callback(event);
    },
    showView(name) {
      showCalls.push(name);
      if (typeof window.workspaceViewChanged === 'function') window.workspaceViewChanged(name);
    },
    setApp(app) {
      appCalls.push(app);
      if (typeof window.workspaceAppChanged === 'function') window.workspaceAppChanged(app);
    },
  };
  if (options.denyStorage) {
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('storage denied'); } });
  } else {
    window.localStorage = storage;
  }

  // 让 location.hash 赋值真的触发 hashchange(浏览器行为),用来验证自身写 hash 不会递归。
  hashListener = () => window.emit('hashchange');

  const context = vm.createContext({
    document: doc,
    window,
    activeDialog: null,
    navigator: { platform: options.platform || 'MacIntel', userAgent: 'node-test' },
    console,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(SOURCE, context, { filename: 'public/js/workspace.js' });

  const boot = () => {
    doc.readyState = 'interactive';
    doc.emit('DOMContentLoaded');
    return harness;
  };
  const harness = {
    doc, window, context, elements, navLinks, showCalls, appCalls, storage, sections,
    get: id => elements.get(id),
    boot,
    hash: () => location.hash,
    setHash(value) { location.hash = value; },
    goBack,
    pushes: () => pushCalls.slice(),
    replaces: () => replaceCalls.slice(),
    resetHistory() { pushCalls.length = 0; replaceCalls.length = 0; showCalls.length = 0; appCalls.length = 0; },
    entries: () => entries.slice(),
    keydown(target, event) { return target.emit('keydown', event); },
    documentKeydown(event) { return doc.emit('keydown', event); },
    focusin(target) { return doc.emit('focusin', { target }); },
    // 需要读 app.js 侧状态(curApp / view)时用,外壳自己的状态在闭包里,只通过回调观察。
    run(code) { return vm.runInContext(code, context); },
  };
  return harness;
}

test('初始优先级:URL hash 胜过保存的视图,保存值胜过概览;主题先于样式落盘', () => {
  const fromHash = setup({ hash: '#providers?app=codex', storage: { 'mixr.ui.view': 'compact', 'mixr.ui.app': 'claude' } });
  // 主题在脚本解析时就该落到 <html>,不等 DOMContentLoaded(否则首帧会闪深色)。
  fromHash.get('theme-select').value = 'system';
  fromHash.boot();
  assert.deepEqual(fromHash.appCalls, ['codex'], 'URL 里的 app 覆盖保存值');
  assert.deepEqual(fromHash.showCalls, ['providers'], 'URL 里的视图覆盖保存值');
  assert.equal(fromHash.hash(), '#providers?app=codex', '规范化后不应改写有效深链');
  assert.equal(fromHash.doc.title, 'Codex 渠道 · Mixrouter', '标题要说明当前客户端');

  const fromStore = setup({ storage: { 'mixr.ui.view': 'compact', 'mixr.ui.app': 'codex', 'mixr.ui.theme': 'light' } });
  assert.equal(fromStore.doc.documentElement.getAttribute('data-theme'), 'light', '样式表加载前就要带上主题');
  fromStore.boot();
  assert.deepEqual(fromStore.showCalls, ['compact']);
  assert.deepEqual(fromStore.appCalls, ['codex']);
  assert.equal(fromStore.hash(), '#compact');
  assert.equal(fromStore.doc.title, '压缩设置 · Mixrouter');
  assert.equal(fromStore.get('theme-select').value, 'light');

  const fallback = setup();
  fallback.boot();
  assert.deepEqual(fallback.showCalls, ['overview']);
  assert.deepEqual(fallback.appCalls, ['claude']);
  assert.equal(fallback.hash(), '#overview', '初始化用 replaceState 归一,不额外压一条历史');
  assert.equal(fallback.doc.documentElement.hasAttribute('data-theme'), false, 'system 不写 data-theme');
  assert.equal(fallback.doc.documentElement.style.colorScheme, 'light dark');
});

test('移除的客户端视图:旧深链与偏好回概览,快速跳转不再提供入口', () => {
  for (const options of [{ hash: '#dsh' }, { storage: { 'mixr.ui.view': 'dsh' } }]) {
    const h = setup(options);
    h.boot();
    assert.deepEqual(h.showCalls, ['overview']);
    assert.equal(h.hash(), '#overview');
    assert.equal(h.doc.title, '概览 · Mixrouter');
    h.resetHistory();
    h.window.workspaceNavigate('dsh');
    h.window.workspaceViewChanged('dsh');
    assert.deepEqual(h.showCalls, [], '旧视图名不能重新进入导航');
    assert.equal(h.hash(), '#overview');

    h.get('quick-nav-open').click();
    const input = h.get('quick-nav-input');
    for (const query of ['dsh']) {
      input.value = query;
      input.emit('input');
      assert.equal(h.get('quick-nav-list').children.length, 0, `${query} 不再提供跳转目标`);
    }
    input.emit('keydown', { key: 'Escape' });
  }
  assert.doesNotMatch(INDEX, /href="#dsh"|data-view="dsh"|id="view-dsh"/);
  assert.doesNotMatch(SOURCE, /dsh:|view: 'dsh'/);
});

test('压缩设置成为独立视图:侧栏入口、深链与快速跳转都指向它', () => {
  const h = setup({ hash: '#compact' });
  h.boot();
  assert.deepEqual(h.showCalls, ['compact']);
  assert.equal(h.hash(), '#compact');
  assert.equal(h.doc.title, '压缩设置 · Mixrouter');
  const active = h.navLinks.filter(link => link.classList.contains('active'));
  assert.equal(active.length, 1);
  assert.equal(active[0].dataset.view, 'compact');
  assert.equal(active[0].dataset.app, undefined);
  h.get('quick-nav-open').click();
  const input = h.get('quick-nav-input');
  for (const query of ['压缩', 'compact']) {
    input.value = query;
    input.emit('input');
    assert.equal(h.get('quick-nav-list').children.length, 1, `${query} 命中压缩设置入口`);
    const label = h.get('quick-nav-list').children[0].children.find(child => child.className === 'quick-nav-item-label');
    assert.equal(label && label.textContent, '压缩设置');
  }
  input.emit('keydown', { key: 'Enter' });
  assert.equal(h.showCalls.at(-1), 'compact');
  assert.equal(h.hash(), '#compact');
  assert.equal(h.get('quick-nav-mask').open, false);
  assert.match(INDEX, /href="#compact" data-view="compact"/);
  assert.match(INDEX, /id="view-compact"/);
});

test('已删除的旧路径:#routes 归一为 #compact,#harness 与 zcode 客户端回合理默认', () => {
  // 旧的通用路由编辑器没有了,但老书签仍应落到管压缩的那一页。
  const legacy = setup({ hash: '#routes' });
  legacy.boot();
  assert.deepEqual(legacy.showCalls, ['compact']);
  assert.equal(legacy.hash(), '#compact', '深链归一到新视图');

  const storedLegacy = setup({ storage: { 'mixr.ui.view': 'routes' } });
  storedLegacy.boot();
  assert.deepEqual(storedLegacy.showCalls, ['overview'], '保存的旧视图名回概览');
  assert.equal(storedLegacy.hash(), '#overview');

  for (const options of [{ hash: '#harness' }, { storage: { 'mixr.ui.view': 'harness', 'mixr.ui.app': 'codex' } }]) {
    const h = setup(options);
    h.boot();
    assert.deepEqual(h.showCalls, ['overview'], 'Harness 没有替代页,回概览');
    assert.equal(h.hash(), '#overview');
    h.resetHistory();
    h.window.workspaceNavigate('harness');
    h.window.workspaceViewChanged('harness');
    assert.deepEqual(h.showCalls, [], '旧视图名不能重新进入导航');
    assert.equal(h.hash(), '#overview');
  }

  // 已删除客户端:URL 里还带 app=zcode 时按默认客户端打开,不崩也不停在无效 app。
  const zcode = setup({ hash: '#providers?app=zcode' });
  zcode.boot();
  assert.deepEqual(zcode.appCalls, ['claude']);
  assert.equal(zcode.hash(), '#providers', '无效 app 被归一掉');
  assert.equal(zcode.doc.title, 'Claude Code 渠道 · Mixrouter');

  assert.doesNotMatch(INDEX, /href="#routes"|data-view="routes"|id="view-routes"/);
  assert.doesNotMatch(INDEX, /data-app="zcode"|id="view-harness"/);
  assert.doesNotMatch(SOURCE, /routes: '|harness: '|zcode: '/);
});

test('存储被拒(隐私模式)时默认值照常生效,不抛错也不假持久化', () => {
  const h = setup({ denyStorage: true });
  assert.doesNotThrow(() => h.boot());
  assert.deepEqual(h.showCalls, ['overview']);
  assert.deepEqual(h.appCalls, ['claude']);
  assert.equal(h.hash(), '#overview');
  const select = h.get('theme-select');
  select.value = 'dark';
  select.emit('change');
  assert.equal(h.doc.documentElement.getAttribute('data-theme'), 'dark', '本次切换仍要生效');
  assert.doesNotThrow(() => h.window.workspaceViewChanged('settings'));
  assert.equal(h.hash(), '#settings');
});

test('hashchange 前进/后退:切换视图与客户端,非法视图回概览,自身写 hash 不递归', () => {
  const h = setup();
  h.boot();
  h.showCalls.length = 0;
  h.appCalls.length = 0;

  h.setHash('#providers?app=codex');
  assert.equal(h.showCalls.join(','), 'providers', 'setApp 之后才切视图,且各只触发一次');
  assert.equal(h.appCalls.join(','), 'codex');

  h.setHash('#sessions');
  assert.equal(h.showCalls.join(','), 'providers,sessions');
  assert.equal(h.hash(), '#sessions');

  // 同一个 hash 再触发一次:状态已一致,不应重复 showView(这就是递归的入口)。
  h.window.emit('hashchange');
  assert.equal(h.showCalls.join(','), 'providers,sessions');

  h.setHash('#not-a-view');
  assert.equal(h.showCalls.at(-1), 'overview', '非法视图回概览');
  assert.equal(h.hash(), '#overview', 'URL 被改写,而不是停在旧 hash 上');

  // 后退到渠道页:客户端随后备 hash 里的 app 恢复
  h.setHash('#providers?app=codex');
  assert.equal(h.showCalls.at(-1), 'providers');
  assert.equal(h.appCalls.at(-1), 'codex');

  // 已删除客户端的旧链接:视图照常进入,客户端落到默认 Claude。
  h.setHash('#providers?app=zcode');
  assert.equal(h.showCalls.at(-1), 'providers');
  assert.equal(h.appCalls.at(-1), 'claude');
});

test('主题:浅色/深色写 data-theme 并持久化,跟随系统移除属性', () => {
  const h = setup();
  h.boot();
  const select = h.get('theme-select');

  select.value = 'dark';
  select.emit('change');
  assert.equal(h.doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(h.storage.dump()['mixr.ui.theme'], 'dark');

  select.value = 'light';
  select.emit('change');
  assert.equal(h.doc.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(h.storage.dump()['mixr.ui.theme'], 'light');

  select.value = 'system';
  select.emit('change');
  assert.equal(h.doc.documentElement.hasAttribute('data-theme'), false);
  assert.equal(h.storage.dump()['mixr.ui.theme'], 'system');
  assert.equal(h.doc.documentElement.style.colorScheme, 'light dark');
});

test('快速跳转:按钮打开、过滤、方向键+回车跳转,关闭后焦点回正文', () => {
  const h = setup();
  h.boot();
  h.showCalls.length = 0;
  h.appCalls.length = 0;

  h.get('quick-nav-open').click();
  const dialog = h.get('quick-nav-mask');
  const input = h.get('quick-nav-input');
  assert.equal(dialog.open, true, '用原生 showModal');
  assert.equal(dialog.hidden, false, '关闭态的 hidden 兜底要放开');
  assert.equal(h.doc.activeElement, input, '打开后焦点在搜索框');
  assert.equal(h.get('quick-nav-list').children.length, 12, '十个页面 + 两个渠道客户端入口');

  input.value = 'codex';
  input.emit('input');
  assert.equal(h.get('quick-nav-list').children.length, 1, '只留 Codex 渠道');
  assert.equal(h.get('quick-nav-empty').hidden, true);

  input.value = '不存在的页面';
  input.emit('input');
  assert.equal(h.get('quick-nav-list').children.length, 0);
  assert.equal(h.get('quick-nav-empty').hidden, false);

  input.value = '渠道';
  input.emit('input');
  const count = h.get('quick-nav-list').children.length;
  assert.ok(count >= 1);
  input.emit('keydown', { key: 'ArrowDown' });
  input.emit('keydown', { key: 'Enter' });
  assert.equal(dialog.open, false, '选择后关闭');
  assert.equal(dialog.hidden, true, '关闭后补 hidden,样式表不能把它顶回来');
  assert.ok(h.showCalls.length >= 1);
  assert.equal(h.doc.activeElement, h.get('main'), '跳转后焦点落到主内容区');
});

test('快速跳转的 Esc 关闭并把焦点还给打开前的元素', () => {
  const h = setup();
  h.boot();
  const opener = h.get('quick-nav-open');
  opener.focus();
  opener.click();
  const input = h.get('quick-nav-input');
  assert.equal(h.doc.activeElement, input);
  input.emit('keydown', { key: 'Escape' });
  assert.equal(h.get('quick-nav-mask').open, false);
  assert.equal(h.get('quick-nav-mask').hidden, true);
  assert.equal(h.doc.activeElement, opener);
});

test('⌘/Ctrl+K:正常打开并拦截浏览器默认;其他弹窗开着时完全不介入', () => {
  const h = setup();
  h.boot();
  const dialog = h.get('quick-nav-mask');

  h.context.activeDialog = { id: 'mask' };
  const blocked = h.documentKeydown({ key: 'k', metaKey: true });
  assert.equal(dialog.open, false, 'activeDialog 期间不许叠一层');
  assert.equal(blocked.defaultPrevented, false, '没打开就不该拦浏览器默认行为');

  h.context.activeDialog = null;
  const opened = h.documentKeydown({ key: 'k', ctrlKey: true });
  assert.equal(dialog.open, true);
  assert.equal(opened.defaultPrevented, true, '只有真的打开时才 preventDefault');
});

test('输入框里的 Ctrl+K 留给系统编辑键,⌘K 仍然打开跳转', () => {
  const h = setup();
  h.boot();
  const dialog = h.get('quick-nav-mask');
  const input = h.get('theme-select');

  const kept = h.documentKeydown({ key: 'k', ctrlKey: true, target: input });
  assert.equal(dialog.open, false, '输入控件里的 Ctrl+K 是删到行尾,不能抢');
  assert.equal(kept.defaultPrevented, false);

  const opened = h.documentKeydown({ key: 'k', metaKey: true, target: input });
  assert.equal(dialog.open, true, '⌘K 在任何位置都可用');
  assert.equal(opened.defaultPrevented, true);
});

test('移动端抽屉:开关、Escape 与弹窗保护', () => {
  const h = setup();
  h.boot();
  const toggle = h.get('sidebar-toggle');
  const backdrop = h.get('sidebar-backdrop');

  toggle.click();
  assert.equal(h.doc.body.classList.contains('nav-open'), true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(backdrop.hidden, false);
  assert.equal(h.get('sidebar').inert, false, '打开的抽屉必须能被键盘访问');
  assert.equal(h.doc.activeElement, h.navLinks[0], '打开后焦点进第一个导航项');

  h.documentKeydown({ key: 'Escape' });
  assert.equal(h.doc.body.classList.contains('nav-open'), false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(backdrop.hidden, true);
  assert.equal(h.doc.activeElement, toggle, 'Escape 关闭后焦点回开关');

  // 有弹窗时,按钮点了也不能开(见 app.js showDialog 的 inert 之外再加一道保险)
  h.context.activeDialog = { id: 'mask' };
  toggle.click();
  assert.equal(h.doc.body.classList.contains('nav-open'), false);
  h.get('quick-nav-open').click();
  assert.equal(h.get('quick-nav-mask').open, false);
});

test('窄屏下收起的侧栏从 Tab 序列里摘出去,桌面端不受影响', () => {
  const mobile = setup({ mobile: true });
  mobile.boot();
  assert.equal(mobile.get('sidebar').inert, true, '收起的抽屉只是移出视口,必须 inert');

  mobile.get('sidebar-toggle').click();
  assert.equal(mobile.get('sidebar').inert, false, '打开后恢复可访问');

  mobile.documentKeydown({ key: 'Escape' });
  assert.equal(mobile.get('sidebar').inert, true, '再次收起');

  // app.js hideDialog 会无条件把 inert 置回 false;下一条状态同步要把它补回来
  mobile.context.activeDialog = { id: 'mask' };
  mobile.get('sidebar').inert = true;
  mobile.context.activeDialog = null;
  mobile.get('sidebar').inert = false;
  mobile.window.workspaceViewChanged('compact');
  assert.equal(mobile.get('sidebar').inert, true);

  const desktop = setup();
  desktop.boot();
  assert.equal(desktop.get('sidebar').inert, false, '桌面端侧栏常驻,不能 inert');
});

test('后退回裸 #providers 停在 Claude,不拿上次保存的客户端解释 URL', () => {
  // 真实浏览器复现的 bug:渠道页从 Claude 点 Codex → URL 变 #providers?app=codex,
  // 后退回 #providers 时页面却留在 Codex(URL 说 Claude,界面说 Codex)。
  const h = setup({ hash: '#providers', storage: { 'mixr.ui.app': 'codex' } });
  h.boot();
  assert.deepEqual(h.appCalls, ['claude'], '裸 #providers 是显式 URL,固定 Claude,不读保存值');

  h.window.setApp('codex');
  assert.equal(h.hash(), '#providers?app=codex');
  h.appCalls.length = 0;

  assert.equal(h.goBack(), true);
  assert.equal(h.hash(), '#providers');
  assert.deepEqual(h.appCalls, ['claude'], '后退后客户端必须跟着 URL 回到 Claude');
  assert.equal(h.showCalls.at(-1), 'providers');
});

test('首次打开没有 hash 时才恢复保存的客户端;显式 #providers 一律 Claude', () => {
  const fresh = setup({ storage: { 'mixr.ui.app': 'codex', 'mixr.ui.view': 'providers' } });
  fresh.boot();
  assert.deepEqual(fresh.appCalls, ['codex'], '没有 URL 信息时偏好优先');

  const explicit = setup({ hash: '#providers', storage: { 'mixr.ui.app': 'codex' } });
  explicit.boot();
  assert.deepEqual(explicit.appCalls, ['claude'], '显式 URL 覆盖偏好');

  const anchor = setup({ hash: '#main', storage: { 'mixr.ui.app': 'codex', 'mixr.ui.view': 'sessions' } });
  anchor.boot();
  assert.deepEqual(anchor.showCalls, ['sessions'], '#main 不是视图,按无 hash 处理');
  assert.deepEqual(anchor.appCalls, ['codex']);
  assert.equal(anchor.hash(), '#sessions', '锚点要被归一成当前视图');
});

test('非法 hash 用 replaceState 归位,不往历史里压第二条', () => {
  const h = setup();
  h.boot();
  h.resetHistory();

  h.setHash('#not-a-view');
  assert.deepEqual(h.showCalls, [], '已经在概览时只改写 URL,不重渲染');
  assert.equal(h.hash(), '#overview');
  assert.deepEqual(h.pushes(), ['#not-a-view'], '只有用户自己那一步进历史');
  assert.deepEqual(h.replaces(), ['#overview'], '归位走 replaceState');
  assert.deepEqual(h.entries(), ['#overview', '#overview'], '坏 hash 不能在历史里留痕');

  h.goBack();
  assert.equal(h.hash(), '#overview', '后退不会又回到坏 hash');
  assert.equal(h.showCalls.at(-1), undefined, '后退回同一条目也不需要重渲染');
});

test('skip-link #main:保留正文跳转,不切视图,也不新增历史', () => {
  const h = setup({ hash: '#providers?app=codex' });
  h.boot();
  h.resetHistory();

  h.setHash('#main');
  assert.deepEqual(h.showCalls, [], '跳正文不是切视图');
  assert.deepEqual(h.appCalls, [], '客户端不变');
  assert.equal(h.doc.activeElement, h.get('main'), '焦点要落到正文');
  assert.equal(h.hash(), '#providers?app=codex', 'URL 归位到当前视图');
  assert.deepEqual(h.pushes(), ['#main']);
  assert.deepEqual(h.replaces(), ['#providers?app=codex']);
});

test('点击 skip-link:焦点进正文,不新增历史,视图与客户端都不动', () => {
  const h = setup({ hash: '#providers?app=codex' });
  h.boot();
  h.resetHistory();
  const before = h.entries().length;

  const event = h.get('skip-link').emit('click');
  assert.equal(event.defaultPrevented, true, '自己接管锚点,避免浏览器先压一条 #main');
  assert.equal(h.doc.activeElement, h.get('main'));
  assert.deepEqual(h.showCalls, []);
  assert.deepEqual(h.appCalls, []);
  assert.equal(h.entries().length, before, '历史条数不变');
  assert.equal(h.hash(), '#providers?app=codex');
});

test('抽屉打开时 Tab 在抽屉链接与开关之间循环,不落到遮罩后的 workspace', () => {
  const h = setup({ mobile: true });
  h.boot();
  h.get('sidebar-toggle').click();
  assert.equal(h.doc.activeElement, h.navLinks[0]);

  const outside = h.get('quick-nav-open');
  outside.focus();
  const rescued = h.documentKeydown({ key: 'Tab' });
  assert.equal(rescued.defaultPrevented, true, '焦点逃出去时要拉回抽屉');
  assert.equal(h.doc.activeElement, h.navLinks[0]);

  const toLast = h.documentKeydown({ key: 'Tab', shiftKey: true });
  assert.equal(toLast.defaultPrevented, true);
  assert.equal(h.doc.activeElement, h.get('sidebar-toggle'), 'Shift+Tab 从首项绕到开关');

  const wrap = h.documentKeydown({ key: 'Tab' });
  assert.equal(wrap.defaultPrevented, true);
  assert.equal(h.doc.activeElement, h.navLinks[0], 'Tab 从开关绕回首项');

    // 桌面端不做陷阱:侧栏常驻,焦点按正常顺序走
  const desktop = setup();
  desktop.boot();
  const abroad = desktop.get('quick-nav-open');
  abroad.focus();
  const free = desktop.documentKeydown({ key: 'Tab' });
  assert.equal(free.defaultPrevented, false, '桌面端不许拦 Tab');
  assert.equal(desktop.doc.activeElement, abroad);
});

// ---------------------------------------------------------------- 桌面侧栏收起

test('桌面侧栏收起/展开:状态落在 <html data-sidebar>,偏好落盘,焦点跟着开关走', () => {
  const h = setup();
  h.boot();
  const collapse = h.get('sidebar-collapse');
  const toggle = h.get('sidebar-toggle');

  assert.equal(h.doc.documentElement.hasAttribute('data-sidebar'), false, '默认是展开的');
  assert.equal(collapse.getAttribute('aria-expanded'), 'true');
  assert.equal(collapse.getAttribute('aria-label'), '收起侧栏');
  assert.equal(toggle.getAttribute('aria-label'), '打开导航');

  collapse.click();
  // 属性写在 <html> 上而不是 body:workspace.js 在 <head> 里就落它,刷新不会先闪完整侧栏。
  assert.equal(h.doc.documentElement.getAttribute('data-sidebar'), 'rail');
  assert.equal(h.storage.dump()['mixr.ui.rail'], '1', '收起偏好要落盘');
  assert.equal(collapse.getAttribute('aria-expanded'), 'false');
  assert.equal(collapse.getAttribute('aria-label'), '展开侧栏');
  assert.equal(toggle.getAttribute('aria-label'), '展开侧栏', '桌面端顶栏开关这时只用来把侧栏叫回来');
  assert.equal(h.doc.activeElement, toggle, '收起后焦点交给那个能展开它的开关');
  assert.equal(h.doc.body.classList.contains('nav-open'), false, '桌面收起不是抽屉,不许加 nav-open');

  toggle.click();
  assert.equal(h.doc.documentElement.hasAttribute('data-sidebar'), false, '再点一次就是展开');
  assert.equal(h.storage.dump()['mixr.ui.rail'], '0');
  assert.equal(h.doc.activeElement, h.navLinks[0], '展开后焦点进第一个导航项');
  assert.equal(h.doc.body.classList.contains('nav-open'), false, '桌面端点它不能变成开抽屉');
});

test('存储被拒时桌面收起仍生效:当次不抛错,也不要求偏好写成功', () => {
  // 隐私模式 / 配额满:localStorage 的 getter 直接抛。收起是纯界面状态,不能因此失效。
  const h = setup({ denyStorage: true });
  h.boot();
  h.get('sidebar-collapse').click();
  assert.equal(h.doc.documentElement.getAttribute('data-sidebar'), 'rail', '当次仍要收起');
  assert.equal(h.get('sidebar-toggle').getAttribute('aria-label'), '展开侧栏');
  h.get('sidebar-toggle').click();
  assert.equal(h.doc.documentElement.hasAttribute('data-sidebar'), false, '没有存储也能再展开');
});

test('窄屏忽略桌面收起:偏好为 rail 时点开关仍是开抽屉,Tab 与 Escape 照常', () => {
  // 偏好可能是上次在桌面存下的;窄屏里样式表忽略 data-sidebar,开关必须还是抽屉开关。
  const h = setup({ mobile: true, storage: { 'mixr.ui.rail': '1' } });
  h.boot();
  assert.equal(h.doc.documentElement.getAttribute('data-sidebar'), 'rail', '读到的偏好照写,由样式表决定要不要理会');
  assert.equal(h.get('sidebar').inert, true, '抽屉收着时仍要把侧栏摘出 Tab 序列');

  const toggle = h.get('sidebar-toggle');
  toggle.click();
  assert.equal(h.doc.body.classList.contains('nav-open'), true, '窄屏点它必须开抽屉,不能当成「展开侧栏」');
  assert.equal(h.get('sidebar').inert, false, '打开后菜单可键盘访问');
  assert.equal(h.doc.activeElement, h.navLinks[0], '焦点进第一个导航项');

  h.doc.activeElement = toggle;                 // 开关是循环里的最后一项
  const wrap = h.documentKeydown({ key: 'Tab' });
  assert.equal(wrap.defaultPrevented, true);
  assert.equal(h.doc.activeElement, h.navLinks[0], 'Tab 从开关绕回首项');

  h.documentKeydown({ key: 'Escape' });
  assert.equal(h.doc.body.classList.contains('nav-open'), false);
  assert.equal(h.get('sidebar').inert, true, '收起后重新 inert');
  assert.equal(h.doc.activeElement, toggle, 'Escape 关闭后焦点回开关');
});

test('关掉渠道弹窗后,窄屏隐藏的侧栏立即回到 inert(焦点一移动就补回)', () => {
  const h = setup({ mobile: true });
  h.boot();
  // 模拟 app.js showDialog / hideDialog:打开时 inert=true,关闭时无条件置 false
  h.context.activeDialog = { id: 'mask' };
  h.get('sidebar').inert = true;
  h.context.activeDialog = null;
  h.get('sidebar').inert = false;
  h.focusin(h.get('tab-claude'));
  assert.equal(h.get('sidebar').inert, true, 'hideDialog 的 false 要被外壳补回来');

  // 抽屉打开时不再 inert,菜单可用
  h.get('sidebar-toggle').click();
  assert.equal(h.get('sidebar').inert, false);
});

test('app.js 钩子:视图与客户端偏好落盘,URL 只在渠道页带 app', () => {
  const h = setup();
  h.boot();

  h.window.workspaceViewChanged('diagnostics');
  assert.equal(h.hash(), '#diagnostics');
  assert.equal(h.storage.dump()['mixr.ui.view'], 'diagnostics');
  assert.equal(h.doc.title, '诊断 · Mixrouter');

  h.window.workspaceAppChanged('codex');
  assert.equal(h.hash(), '#diagnostics', '非渠道页不把 app 写进 URL');
  assert.equal(h.storage.dump()['mixr.ui.app'], 'codex');

  h.window.workspaceViewChanged('providers');
  assert.equal(h.hash(), '#providers?app=codex');

  h.window.workspaceAppChanged('claude');
  assert.equal(h.hash(), '#providers', 'claude 是默认值,保持干净');
});

test('快捷键提示按平台写,不提示本机不存在的组合', () => {
  const mac = setup();
  mac.boot();
  assert.equal(mac.get('quick-nav-kbd').textContent, '⌘K');
  const win = setup({ platform: 'Win32' });
  win.boot();
  assert.equal(win.get('quick-nav-kbd').textContent, 'Ctrl K');
});

test('外壳不做任何业务请求:没有 fetch,也不碰业务数据', () => {
  const h = setup();
  h.boot();
  h.window.workspaceViewChanged('usage');
  h.get('quick-nav-open').click();
  assert.equal(typeof h.context.fetch, 'undefined', '源码不应引用 fetch');
});

// ---------------------------------------------------------------- 外壳结构(CC Switch 版式)

test('客户端导航:只有当前客户端亮起,标题与 body 状态跟着 app 走', () => {
  const h = setup({ hash: '#providers?app=codex' });
  h.boot();

  const active = h.navLinks.filter(link => link.classList.contains('active'));
  assert.equal(active.length, 1, '两个客户端入口不能一起亮');
  assert.equal(active[0].dataset.app, 'codex');
  assert.equal(active[0].getAttribute('aria-current'), 'page');
  assert.equal(h.get('breadcrumb-view').textContent, 'Codex 渠道', '标题必须说明当前客户端');
  assert.equal(h.doc.body.getAttribute('data-view'), 'providers');
  assert.equal(h.doc.body.getAttribute('data-app'), 'codex');

  h.window.workspaceAppChanged('claude');
  const next = h.navLinks.filter(link => link.classList.contains('active'));
  assert.equal(next.length, 1);
  assert.equal(next[0].dataset.app, 'claude');
  assert.equal(h.get('breadcrumb-view').textContent, 'Claude Code 渠道');
  assert.equal(h.hash(), '#providers', 'claude 是默认值,URL 保持干净');

  h.setHash('#usage');
  const usageActive = h.navLinks.filter(link => link.classList.contains('active'));
  assert.equal(usageActive.length, 1);
  assert.equal(usageActive[0].dataset.view, 'usage');
  assert.equal(usageActive[0].dataset.app, undefined, '普通页面不能点亮客户端入口');
  assert.equal(h.get('breadcrumb-view').textContent, '用量统计');
});

test('顶栏搬运:当前页 .head > .actions 原样进顶栏,切页时放回自己的 head', () => {
  const h = setup({ hash: '#compact' });
  h.boot();
  const tray = h.get('topbar-page-actions');
  const routes = h.sections.get('compact');
  assert.equal(routes.actions.parentElement, tray, '当前页动作进顶栏');
  assert.deepEqual(tray.children, [routes.actions], '顶栏只放当前页那一组');

  h.setHash('#usage');
  const usage = h.sections.get('usage');
  assert.equal(usage.actions.parentElement, tray);
  assert.deepEqual(tray.children, [usage.actions]);
  assert.equal(routes.actions.parentElement, routes.head, '离开的页把动作放回原处');
  assert.equal(routes.head.children.at(-1), routes.actions, '回到 head 里原来的位置');

  h.setHash('#overview');
  assert.equal(tray.children.length, 0, '概览没有动作,顶栏留空');
  assert.equal(usage.actions.parentElement, usage.head);
});

test('用量页隐藏全局刷新,外壳就绪后章节 h1 只留给读屏', () => {
  const h = setup({ hash: '#usage' });
  h.boot();
  assert.equal(h.get('refresh-btn').hidden, true, '用量页用「立即同步」,不留两个刷新');
  assert.equal(h.doc.body.classList.contains('shell-ready'), true);
  for (const view of ['overview', 'usage', 'providers']) {
    assert.equal(h.sections.get(view).h1.classList.contains('sr-only'), true, `${view} 的 h1 不能视觉重复`);
  }

  h.setHash('#settings');
  assert.equal(h.get('refresh-btn').hidden, false, '其他页保留全局刷新');
});

test('index.html:侧栏直接给出两个客户端入口,顶栏接收页面动作', () => {
  const links = [...INDEX.matchAll(/<a\b[^>]*data-view="providers"[^>]*>/g)].map(match => match[0]);
  assert.equal(links.length, 2, '渠道页入口就是两个客户端,不再另设一条「渠道与 Key」');
  for (const [app, href] of [['claude', '#providers'], ['codex', '#providers?app=codex']]) {
    const link = links.find(tag => tag.includes(`data-app="${app}"`));
    assert.ok(link, `缺少 ${app} 入口`);
    assert.ok(link.includes(`href="${href}"`), `${app} 的深链必须是 ${href}`);
  }
  assert.ok(INDEX.includes('id="topbar-page-actions"'), '顶栏必须有动作容器');
  assert.ok(INDEX.includes('id="breadcrumb-view"'), '顶栏标题沿用 #breadcrumb-view');
  assert.ok(!INDEX.includes('breadcrumb-base'), '不再保留「工作区 /」面包屑');
  assert.ok(INDEX.includes('id="refresh-btn"'), 'app.js 依赖 #refresh-btn');
  for (const view of ['overview', 'usage', 'providers', 'compact', 'sessions', 'diagnostics', 'settings']) {
    assert.ok(INDEX.includes(`id="view-${view}"`), `缺少视图 ${view}`);
  }
  assert.ok(INDEX.indexOf('id="theme-select"') > INDEX.indexOf('class="sidebar-footer"'), '主题控件收进侧栏底部');
});

test('index.html:压缩设置是独立视图,控件默认展开且 DOM id 保持', () => {
  const start = INDEX.indexOf('id="view-compact"');
  const end = INDEX.indexOf('id="view-sessions"');
  assert.ok(start > 0 && end > start, '压缩设置必须是独立 section');
  const compact = INDEX.slice(start, end);
  for (const id of ['compact-panel', 'compact-current', 'compact-provider', 'compact-model',
    'compact-model-custom', 'compact-key', 'compact-key-hint', 'compact-status', 'compact-msg',
    'reload-compact', 'save-compact', 'compact-window-panel', 'window-scope', 'window-project',
    'window-value', 'window-current', 'window-coverage', 'window-coverage-text', 'window-layers',
    'window-status', 'window-msg', 'reload-window', 'save-window']) {
    assert.ok(compact.includes(`id="${id}"`), `压缩设置缺少 ${id}`);
  }
  // 不再被折进 <details> 组里:两个面板都是 section 的直接子节点。
  assert.equal(compact.includes('id="compact-group"'), false, '压缩设置不再默认折叠');
  assert.equal(compact.includes('id="compact-summary"'), false, '折叠组标题已随折叠组删除');
});

test('index.html:用量页 DOM 契约完整,且不再有面积图与费用', () => {
  const start = INDEX.indexOf('id="view-usage"');
  const end = INDEX.indexOf('id="view-providers"');
  assert.ok(start > 0 && end > start, '用量页必须是独立 section');
  const usage = INDEX.slice(start, end);
  const ids = [
    'usage-title', 'usage-sync', 'usage-interval', 'usage-last-sync', 'usage-source-toggle',
    'usage-source', 'usage-source-detail', 'usage-app', 'usage-provider', 'usage-model',
    'usage-range-select', 'usage-status-filter', 'usage-clear-filters',
    'usage-reqs', 'usage-request-hint', 'usage-tokens', 'usage-token-split',
    'usage-cache', 'usage-cache-hint', 'usage-success', 'usage-ok-rate', 'usage-speed', 'usage-ttfb',
    'usage-range-label', 'usage-chart-holder', 'usage-heatmap', 'usage-chart-empty', 'usage-chart-tooltip',
    'usage-calendar-summary', 'usage-calendar-expand', 'usage-status',
    'usage-daily-details', 'usage-daily-rows',
    'usage-tab-requests', 'usage-tab-providers', 'usage-tab-models',
    'usage-detail-panel', 'usage-detail-table', 'usage-table-head', 'usage-rows', 'usage-count',
    'usage-prev', 'usage-next', 'usage-page-label', 'usage-intro',
  ];
  for (const id of ids) assert.ok(usage.includes(`id="${id}"`), `用量页缺 #${id}`);
  for (const cls of ['usage-bar', 'usage-apps', 'usage-filters', 'usage-grid', 'usage-chart', 'usage-chart-head',
    'usage-detail-head', 'usage-detail-tabs', 'usage-pagination', 'usage-trend-table', 'metric']) {
    assert.ok(new RegExp(`class="[^"]*\\b${cls}\\b`).test(usage), `用量页缺 .${cls}`);
  }
  // 图例色阶由外壳给出(usage.js 只往里补当前数据的说明),0 与未覆盖必须各有自己的色块。
  const legend = usage.slice(usage.indexOf('class="heatmap-legend"'));
  assert.ok(legend.length > 0, '外壳要给出一份 .heatmap-legend');
  for (const level of ['0', '1', '2', '3', '4']) {
    assert.ok(legend.includes(`data-level="${level}"`), `图例缺 ${level} 级色块`);
  }
  assert.ok(legend.includes('data-coverage="outside"'), '未覆盖必须是独立色块,不是第 0 级');
  assert.ok(legend.includes('未覆盖'), '未覆盖要有文字标签');
  // 三个协议组按钮:全部 / Anthropic / OpenAI,标签是协议不是客户端。
  for (const app of ['', 'claude', 'codex']) {
    assert.ok(usage.includes(`data-usage-app="${app}"`), `缺少协议组按钮 ${app || '(全部)'}`);
  }
  assert.ok(usage.includes('id="usage-source" hidden'), '来源说明默认收起,首屏留给指标卡');
  assert.ok(usage.includes('id="usage-calendar-expand" onclick="expandUsageCalendar()" hidden'), '更早历史按钮默认隐藏');
  assert.ok(!usage.includes('id="usage-svg"'), '面积图不再渲染');
  assert.ok(!/费用|成本|pricing|cost/i.test(usage), '用量页不展示费用');
  // HTTP 首响应仍须独立标注；供应商的 first_token_ms 可以显示为后台首字。
  const visible = usage.replace(/<!--[\s\S]*?-->/g, '');
  const httpTiming = /<div><span title="[^"]*">首响应 P50<\/span><b id="usage-ttfb">[\s\S]*?<\/div>/.exec(visible)?.[0];
  assert.ok(httpTiming && !/首字/.test(httpTiming), 'HTTP 延迟指标要写「首响应」并给出解释');
  assert.match(httpTiming, /不是首个内容 token/, '「首响应」要带 title 解释它测的是什么');
});

// ---------------------------------------------------------------- 概览小时数据
// app.js 的真实概览逻辑在同一 DOM 替身里运行；只替掉业务边界，不复制渲染或轮询实现。
function setupOverview() {
  const h = setup();
  const ids = [...INDEX.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  for (const id of ids) {
    if (h.elements.has(id)) continue;
    const element = new Element('div'); element.id = id; element.ownerDocument = h.doc;
    h.elements.set(id, element);
  }
  const tabs = new Element('div');
  h.doc.querySelector = selector => selector === '.apptabs' ? tabs : null;
  h.doc.querySelectorAll = selector => selector === 'nav a' ? h.navLinks : selector === 'nav a[data-app]' ? h.navLinks.filter(a => a.dataset.app) : [];
  let clock = new Date('2026-11-06T12:00:00').getTime();
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  Object.assign(h.context, { Date: ClockDate, AbortController, fetch: async () => { throw new Error('unexpected fetch'); }, setInterval: () => 1, clearInterval() {} });
  vm.runInContext(APP, h.context, { filename: 'public/js/app.js' });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/overview.js'), 'utf8'), h.context, { filename: 'public/js/overview.js' });
  h.run("online = true; state = {stats:{reqs:4,inTok:100,outTok:20,exact:true},sessions:[]};");
  const fixture = {
    scope: { source: 'disk+memory', bucket: 'hour' },
    totals: { reqs: 4, tokens_in: 200, tokens_out: 40, cache_read: 160, ok_rate: 75 },
    series: [
      { t: '2026-11-06T11:00', reqs: 3, tokens_in: 100, tokens_out: 20, cache_read: 80 },
      { t: '2026-11-06T10:00', reqs: 1, tokens_in: 100, tokens_out: 20, cache_read: 80 },
    ],
  };
  h.context.__usageFixture = fixture;
  h.run("globalThis.__usageReads=[]; api = async path => { __usageReads.push(path); return __usageFixture; };");
  return Object.assign(h, { advance(ms) { clock += ms; }, fixture, reads: () => Array.from(h.run('__usageReads')) });
}

test('概览仪表盘:四个关键指标、运行信息降小字、只请求与Tokens有真实小时图', async () => {
  const overview = INDEX.slice(INDEX.indexOf('<section id="view-overview"'), INDEX.indexOf('<section id="view-usage"'));
  for (const label of ['今日请求', '今日 Tokens', '成功率', '活跃会话']) assert.ok(overview.includes(label));
  const metrics = overview.slice(overview.indexOf('class="metrics overview-metrics"'), overview.indexOf('class="ov-hourly-details"'));
  assert.match(metrics, /id="ov-metric-reqs"/, '指标区必须实际存在');
  for (const id of ['ov-version', 'ov-uptime', 'ov-revision', 'ov-pid']) {
    assert.equal(metrics.includes(`id="${id}"`), false, `${id} 不能再占大指标卡`);
  }
  assert.equal([...overview.matchAll(/class="ov-trend"/g)].length, 2, '后端只提供请求/Tokens小时历史');
  assert.doesNotMatch(overview, /<input\b|<select\b|<textarea\b/, '概览仍只有只读数据和跳转入口');
  const h = setupOverview();
  await h.run('loadOverviewUsage()');
  assert.equal(h.get('ov-reqs').textContent, '4');
  assert.equal(h.get('ov-token-total').textContent, '400', '真实消耗合计包含缓存读取');
  assert.equal(h.get('ov-success').textContent, '75.0%');
  assert.match(h.get('ov-token-total').getAttribute('title'), /新增输入 200 \/ 输出 40 \/ 缓存读取 160/);
  assert.match(h.get('ov-hourly-rows').innerHTML, /10:00.*11:00/s, '小时数据按时间排序');
  assert.match(h.get('ov-token-trend').innerHTML, /ov-trend-baseline/);
  assert.match(h.get('ov-token-trend').getAttribute('aria-label'), /最近 11:00：200 Tokens/);
});

test('概览小时轮询:仅本页可见且在线、60秒节流与在途去重，state刷新不等待日志聚合', async () => {
  const h = setupOverview();
  h.run("view = 'usage'"); await h.run('loadOverviewUsage()'); assert.equal(h.reads().length, 0);
  h.run("view = 'overview'"); h.doc.hidden = true; await h.run('loadOverviewUsage()'); assert.equal(h.reads().length, 0);
  h.doc.hidden = false; h.run('online = false'); await h.run('loadOverviewUsage()'); assert.equal(h.reads().length, 0);
  h.run('online = true'); await h.run('loadOverviewUsage()');
  assert.match(h.reads()[0], /^\/api\/usage\?range=today&bucket=hour&dashboard=1&limit=1$/);
  h.advance(59999); await h.run('loadOverviewUsage()'); assert.equal(h.reads().length, 1);
  h.advance(1); await h.run('loadOverviewUsage()'); assert.equal(h.reads().length, 2);
  h.advance(60000);
  h.run("api = path => { __usageReads.push(path); return new Promise(resolve => { globalThis.__resolveUsage = resolve; }); }");
  const first = h.run('loadOverviewUsage()'), second = h.run('loadOverviewUsage()');
  assert.equal(first, second, '同一个在途任务共用Promise');
  assert.equal(h.reads().length, 3);
  assert.match(APP, /renderOverviewPage\(\);\s*loadOverviewUsage\(\);/, '成功state刷新触发但不await日志聚合');
  h.run('__resolveUsage(__usageFixture)'); await first;
});

test('概览用量失败:旧值与趋势保留且标过期，失败尝试同样受60秒节流', async () => {
  const h = setupOverview();
  await h.run('loadOverviewUsage()');
  const before = h.get('ov-token-trend').innerHTML;
  h.advance(60000);
  h.run("api = async path => { __usageReads.push(path); throw new Error('offline probe'); }");
  assert.equal(await h.run('loadOverviewUsage()'), false);
  assert.equal(h.get('ov-token-total').textContent, '400');
  assert.equal(h.get('ov-token-trend').innerHTML, before);
  assert.equal(h.get('ov-metric-tokens').dataset.stale, 'true');
  assert.match(h.get('ov-usage-status').textContent, /数据过期.*保留/);
  assert.match(h.get('ov-usage-status').getAttribute('title'), /offline probe/);
  await h.run('loadOverviewUsage()'); assert.equal(h.reads().length, 2, '失败后不能立即重复请求');
});

test('概览小时图:键盘与指针同一读数，数据缺字段不伪造零', async () => {
  const h = setupOverview();
  await h.run('loadOverviewUsage()');
  const plot = h.get('ov-req-trend');
  const cross = new Element('line'), dot = new Element('circle'), tip = new Element('span');
  plot.querySelector = selector => ({ '.ov-trend-crosshair': cross, '.ov-trend-dot': dot, '.ov-trend-tip': tip })[selector];
  plot.getBoundingClientRect = () => ({ left: 0, width: 200 });
  const focused = plot.emit('focus');
  assert.equal(focused.defaultPrevented, false);
  assert.match(tip.textContent, /11:00 · 3 次请求/);
  const left = plot.emit('keydown', { key: 'ArrowLeft' });
  assert.equal(left.defaultPrevented, true);
  assert.match(tip.textContent, /10:00 · 1 次请求/);
  plot.emit('pointermove', { clientX: 200 }); assert.match(tip.textContent, /11:00 · 3 次请求/);
  assert.equal(plot.dataset.hover, 'true');
  plot.emit('pointerleave'); assert.equal(plot.dataset.hover, 'false');
  h.advance(60000);
  h.run("__usageFixture = {totals: {reqs:0}, series:[]}");
  assert.equal(await h.run('loadOverviewUsage()'), false);
  assert.equal(h.get('ov-token-total').textContent, '400', '数据缺失保留旧数字，不冒充新零');
  assert.match(h.get('ov-usage-status').getAttribute('title'), /数据不完整/);
});
