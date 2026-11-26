'use strict';
// The provider renderer's DOM lifecycle is isolated from network and user configuration.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const { runConsole } = require('./console-source');

function fixture() {
  const channels = Array.from({ length: 60 }, (_, index) => ({
    id: 'p' + index, name: 'Provider ' + index, base_url: 'https://fixture.invalid/v1',
    model: 'fixture-model', models: ['fixture-model', 'fixture-other'], wire_api: 'responses', enabled: true,
    keys: [{ id: 'active', label: 'Active', key_masked: '***', enabled: true },
      { id: 'other', label: 'Other', key_masked: '***', enabled: true },
      { id: 'disabled', label: 'Disabled', key_masked: '***', enabled: false }], active_key: 'active',
  }));
  return {
    version: 'test', stats: {}, providers: { claude: [], codex: channels },
    current: { claude: '', codex: '' },
    live: { claude: {}, codex: { connection_mode: 'unconfigured' } },
    router: {}, slots: { claude: [], codex: [] }, sessions: [], cooldowns: [],
  };
}

async function harness(data = fixture()) {
  const elements = new Map(), listeners = new Map();
  let document, runInline = () => {}, scrollY = 0;
  class Element {
    constructor(id = '', tag = 'div') {
      this.id = id; this.tagName = tag.toUpperCase(); this.style = {}; this.dataset = {};
      this.attributes = {}; this.value = ''; this.disabled = false; this.hidden = false; this.children = [];
      this.parentElement = null; this.events = {}; this.isConnected = true; this.open = false;
      const classes = new Set();
      this.classList = { add: (...xs) => xs.forEach(x => classes.add(x)), remove: (...xs) => xs.forEach(x => classes.delete(x)),
        contains: x => classes.has(x), toggle: (x, force) => { const on = force ?? !classes.has(x); on ? classes.add(x) : classes.delete(x); return on; } };
    }
    set innerHTML(value) {
      for (const child of this.children) {
        child.isConnected = false;
        if (child.select) child.select.isConnected = false;
        for (const action of child.actions || []) action.isConnected = false;
      }
      this.children = []; this._html = value;
      if (this.id !== 'prov-grid') return;
      // Simulate a scroll displacement caused by replacing the provider rows.
      scrollY = 0;
      if (!document.activeElement.isConnected) document.activeElement = document.body;
      const cards = [...value.matchAll(/<article\b[^>]*data-provider="([^"]+)"[^>]*>([\s\S]*?)<\/article>/g)];
      let cursor = 100;
      this.children = cards.map(match => {
        const article = new Element('', 'article'); article.dataset.provider = match[1]; article.parentElement = this;
        article.rectTop = cursor;
        article.rowHeight = Math.max(140, [...match[2].matchAll(/<div class="probeline /g)].length * 22 + 140);
        cursor += article.rowHeight;
        article.details = new Element('', 'details'); article.details.parentElement = article;
        const disclosure = /<details class="provider-more"[^>]*>([\s\S]*?)<\/details>/.exec(match[2]);
        article.details.open = !!disclosure?.[0].includes(' open');
        article.details.dataset.provider = match[1];
        article.actions = [];
        for (const item of match[2].matchAll(/<(button|summary)\b([^>]*data-action="([^"]+)"[^>]*)>([\s\S]*?)<\/\1>/g)) {
          const control = new Element('', item[1]); control.dataset = { provider: match[1], action: item[3] };
          control.disabled = /\sdisabled(?:\s|>)/.test(item[2]); control.parentElement = article.details;
          control.textContent = item[4].replace(/<[^>]*>/g, '').trim();
          control.onclick = () => runInline(item[2].match(/\bonclick="([^"]*)"/)?.[1] || '', control);
          article.actions.push(control);
        }
        const selectMatch = /<select class="keypick"[^>]*>([\s\S]*?)<\/select>/.exec(match[2]);
        if (selectMatch) {
          article.select = new Element('', 'select'); article.select.parentElement = article;
          article.select.value = /<option\b[^>]*selected[^>]*value="([^"]+)"/.exec(selectMatch[1])?.[1] || 'active';
          article.select.disabledOptions = [...selectMatch[1].matchAll(/<option\b([^>]*)>/g)].map(m => ({ value: /value="([^"]+)"/.exec(m[1])?.[1], disabled: /\sdisabled\b/.test(m[1]) }));
          article.select.closest = selector => selector === 'article.card[data-provider]' ? article : null;
        }
        article.getBoundingClientRect = () => ({ top: article.rectTop - scrollY, bottom: article.rectTop - scrollY + 120 });
        article.querySelector = selector => selector === 'details.provider-more' ? article.details
          : selector === '[data-action="more"]' ? article.actions.find(item => item.dataset.action === 'more')
          : article.actions.find(item => `[data-action="${item.dataset.action}"]` === selector) || null;
        return article;
      });
    }
    get innerHTML() { return this._html || ''; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    removeAttribute(name) { delete this.attributes[name]; }
    getAttribute(name) { return this.attributes[name]; }
    addEventListener(name, fn) { (this.events[name] ||= []).push(fn); }
    focus(options) {
      if (this.disabled || !this.isConnected) return;
      document.activeElement = this; this.focusOptions = options;
      if (options?.preventScroll) return;
      let card = this;
      while (card && card.tagName !== 'ARTICLE') card = card.parentElement;
      if (card && (card.rectTop < scrollY || card.rectTop >= scrollY + 800)) scrollY = Math.max(0, card.rectTop - 40);
    }
    blur() { document.activeElement = document.body; }
    contains(node) { return node === this || !!node?.parentElement && this.contains(node.parentElement); }
    closest(selector) {
      if (selector === 'details.provider-more' && this.tagName === 'SUMMARY') return this.parentElement;
      if (selector === 'article.card[data-provider]') {
        let node = this;
        while (node && !node.dataset.provider) node = node.parentElement;
        return node || null;
      }
      return null;
    }
    querySelectorAll(selector) {
      if (selector === 'details.provider-more[open]') return this.children.map(c => c.details).filter(d => d.open);
      if (selector === 'details.provider-more') return this.children.map(c => c.details);
      if (selector === 'button[data-action], summary[data-action]') return this.children.flatMap(c => c.actions);
      return [];
    }
    getBoundingClientRect() { return { top: 0, bottom: 0 }; }
    reportValidity() { return true; }
    click() { if (this.onclick) return this.onclick({ preventDefault() {} }); }
  }
  for (const match of html.matchAll(/<([a-z][\w-]*)\b[^>]*\bid="([^"]+)"[^>]*>/gi)) {
    const el = new Element(match[2], match[1]);
    const inline = match[0].match(/\bonclick="([^"]*)"/)?.[1]; if (inline) el.onclick = () => runInline(inline);
    const style = match[0].match(/\bstyle="([^"]*)"/)?.[1]; if (style) for (const decl of style.split(';')) { const i = decl.indexOf(':'); if (i > 0) el.style[decl.slice(0, i).trim()] = decl.slice(i + 1).trim(); }
    elements.set(el.id, el);
  }
  const body = new Element('body', 'body'), grid = elements.get('prov-grid'), scrollingElement = new Element('html', 'html');
  Object.defineProperty(scrollingElement, 'scrollTop', { get: () => scrollY, set: value => { scrollY = value; } });
  document = {
    body, scrollingElement, activeElement: body,
    getElementById: id => elements.get(id) || null,
    querySelector: selector => selector === '.apptabs' ? new Element('', 'div') : selector === 'article[data-provider=p25]' ? grid.children.find(c => c.dataset.provider === 'p25') || null : null,
    querySelectorAll: selector => selector === 'nav a' ? [] : [], addEventListener: (event, fn) => { (listeners.get(event) || listeners.set(event, []).get(event)).push(fn); },
    createElement: tag => new Element('', tag),
  };
  const requests = [];
  const context = vm.createContext({ document, window: { innerHeight: 800, addEventListener() {}, localStorage: undefined }, console, URL, URLSearchParams,
    AbortController, structuredClone, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    fetch: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : undefined;
      requests.push({ url, method: options.method || 'GET', body });
      if (url === '/api/state') return { ok: true, json: async () => structuredClone(data) };
      if (url === '/api/slots') return { ok: true, json: async () => ({ slots: { claude: [], codex: [] } }) };
      if (url === '/api/stats') return { ok: true, json: async () => ({ reqs: 0, ok_rate: 100 }) };
      if (url === '/api/providers/p25') {
        const key = body?.active_key, provider = data.providers.codex.find(item => item.id === 'p25');
        if (key === 'disabled' || key === 'active' && provider.active_key === 'other')
          return { ok: false, status: 400, json: async () => ({ error: 'Fixture rejection' }) };
        if (key) provider.active_key = key;
        if (typeof body?.enabled === 'boolean') provider.enabled = body.enabled;
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (url === '/api/providers/p25/test') return { ok: true, json: async () => { await new Promise(resolve => setTimeout(resolve, 10)); return { ok: true, status: 200, ms: 10 }; } };
      if (url === '/api/providers/p25/models/test') return { ok: true, json: async () => { await new Promise(resolve => setTimeout(resolve, 10)); return { results: [{ ok: true, model: 'fixture-model' }], total_ms: 10 }; } };
      if (url === '/api/providers/p25' && options.method === 'PUT') return { ok: true, json: async () => ({ ok: true }) };
      return { ok: true, json: async () => ({ providers: [] }) };
    },
  });
  const run = code => vm.runInContext(code, context);
  runInline = (code, thisArg) => {
    context.__providerActionThis = thisArg;
    try { return run(`(function(event){${code}}).call(__providerActionThis, {preventDefault(){}})`); }
    finally { delete context.__providerActionThis; }
  };
  runConsole(context);
  await run('refreshTask');
  run("view='providers';curApp='codex';renderProviders();renderSlots=()=>{}");
  return { run, requests, grid, document, get scrollTop() { return scrollY; }, set scrollTop(value) { scrollY = value; } };
}

const providerCard = (h, id = 'p25') => h.grid.children.find(card => card.dataset.provider === id);
const control = (card, action) => card.actions.find(item => item.dataset.action === action);

for (const [action, handler, statusClass] of [['test', 'testProvider', 'testline'], ['probe', 'probeModels', 'probeline']]) {
  test(`${action} keeps disclosures open and preserves document scroll through busy and result renders`, async () => {
    const h = await harness();
    const card = providerCard(h);
    card.details.open = true;
    providerCard(h, 'p16').details.open = true;
    const initialScroll = card.rectTop - 440;
    h.scrollTop = initialScroll;
    control(card, action).focus();

    const pending = h.run(`${handler}('p25')`);
    const busy = providerCard(h);
    assert.match(h.grid.innerHTML, new RegExp(`class="${statusClass} wait"`));
    assert.equal(control(busy, action).disabled, true);
    assert.equal(busy.details.open, true);
    assert.equal(h.scrollTop, initialScroll, 'busy render preserves the current document scroll');
    assert.equal(h.document.activeElement, control(busy, 'more'), 'a disabled action falls back to its summary');
    assert.equal(h.document.activeElement.focusOptions?.preventScroll, true);

    h.scrollTop = 610; // Move away from the focused row while awaiting the response.
    await pending;
    const result = providerCard(h);
    assert.match(h.grid.innerHTML, new RegExp(`class="${statusClass} ok"`));
    assert.equal(control(result, action).disabled, false);
    assert.equal(result.details.open, true);
    assert.equal(providerCard(h, 'p16').details.open, true);
    assert.equal(h.scrollTop, 610, 'result render does not override the scroll made during the request');
    assert.equal(h.document.activeElement, control(result, 'more'), 'the replacement summary keeps focus');
    assert.equal(h.document.activeElement.focusOptions?.preventScroll, true);
  });
}

test('toggling a provider re-sorts it after enabled providers without jumping the document scroll', async () => {
  const h = await harness();
  const card = providerCard(h);
  const initialScroll = card.rectTop - 440;
  h.scrollTop = initialScroll;
  card.details.open = true;
  control(card, 'toggle').focus();
  assert.equal(h.grid.children[25], card);

  const pending = h.run("toggleProvider('p25')");
  assert.equal(h.document.activeElement.id, 'confirm-cancel');
  h.document.getElementById('confirm-ok').click();
  await pending;

  const current = providerCard(h);
  assert.equal(h.grid.children.at(-1), current, 'the disabled provider ranks after all enabled providers');
  assert.equal(current.details.open, true);
  assert.equal(h.document.activeElement, control(current, 'toggle'), 'the replacement toggle keeps focus');
  assert.equal(h.document.activeElement.focusOptions?.preventScroll, true);
  assert.equal(h.scrollTop, initialScroll, 'the sorted row moves; the document viewport does not');
});

test('disabled Keys are not selectable; rejected Key change restores the server-confirmed choice', async () => {
  const h = await harness();
  const card = providerCard(h);
  card.select.focus({ preventScroll: true });
  assert.equal(card.select.disabledOptions.find(option => option.value === 'disabled').disabled, true);
  card.select.value = 'disabled';
  await h.run("setActiveKey('p25','disabled')");
  assert.equal(card.select.value, 'active', 'disabled Key is rejected at the UI boundary and visual selection reconciles');
  assert.equal(h.requests.some(request => request.url === '/api/providers/p25' && request.method === 'PUT'), false);

  card.select.value = 'other';
  await h.run("setActiveKey('p25','other')");
  assert.equal(card.select.value, 'other');
  card.select.value = 'active';
  await h.run("setActiveKey('p25','active')");
  assert.equal(card.select.value, 'other', 'failed request restores the last server-confirmed Key');
  assert.deepEqual(h.requests.filter(request => request.url === '/api/providers/p25' && request.method === 'PUT').map(r => r.body), [{ active_key: 'other' }, { active_key: 'active' }]);
});
