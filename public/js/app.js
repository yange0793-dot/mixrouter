'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const APPS = { claude: { label: 'Claude Code', cfg: '~/.claude/settings.json' }, codex: { label: 'Codex', cfg: '~/.codex/config.toml' } };
const GROUPS = { claude: 'Claude / Anthropic', codex: 'Codex / OpenAI' };
let state = null, view = 'overview', curApp = 'claude', editing = null, editingGroup = 'claude', keyDraft = [];
let testResults = {}, logsTimer = null;
// 模型测活结果按渠道 id 存:renderProviders 每 5 秒整块重绘卡片,DOM 里的结果一重绘就没了,
// 状态必须放在模块级变量里才能活过轮询(和 testResults 是同一个道理)。
let modelProbe = {};
let compactDraft = null, compactBase = '', compactDirty = false, compactRevision = 0, compactCustom = false, savingCompact = false;
// 最近一次压缩保存的"四段结果"。这四件事**各自独立**,把它们揉成一句"已生效"是本页以前最
// 容易误导人的地方:请求成功了不等于配置落了盘,落了盘不等于运行中的服务用上了,服务用上了
// 也不等于旧客户端会话跟着变。所以分开存、分开显示。
//   saved    —— 这次请求本身成功返回
//   written  —— 服务端把配置写进了磁盘(压缩规则的存储)
//   loaded   —— 运行中的服务已经按新配置分发(压缩是服务端路由,不重载进程)
//   restart  —— 客户端要不要重开(压缩不需要;窗口需要新开会话)
let compactOutcome = null;
let windowSnapshot = null, windowDirty = false, windowRevision = 0, windowSelectionRevision = 0, savingWindow = false, windowLoadTask = null;
// 窗口保存的四段结果。这里的真假与压缩模型**不一样**,照抄那句话就会骗人:
// 窗口写的是磁盘上的客户端配置,服务端进程从不热读它,所以"服务已加载"永远不成立,
// 而"客户端需重开(新开会话)"是**必须**的一步。
let windowOutcome = null;
let online = false, lastSync = null, refreshTask = null, activeDialog = null, returnFocus = null, confirmResolve = null, savingProvider = false;
let loadedUiRevision = null;
let codexSlotRevision = 0;
let codexModeDraft = 'direct';
let codexDirectEdit = '', codexDirectValue = '', savingCodexDirect = false, codexDirectMessage = '';
let codexCompactDraft = null, codexCompactEditRevision = 0, savingCodexCompact = false, codexCompactLoadTask = null, codexCompactLoadSequence = 0;
let codexCompactError = '', codexCompactMessage = '', codexCompactStateRevision = 0, codexCompactReadError = '';
// /api/health 的最近一次只读快照(渠道页的可用性徽标与设置页共用)。它是**独立**的一次
// fetch:读失败只让徽标与设置页那一块显示"未读取",绝不阻断 /api/state 的整页刷新。
let liveHealth = null, healthError = '', healthTask = null;
const providerGroup = () => view === 'pi' ? 'claude' : curApp;
const providers = (group = providerGroup()) => state?.providers?.[group] || [];
const allProviders = () => [...providers('claude'), ...providers('codex')];
const handlerArg = value => esc(JSON.stringify(String(value))); // Escape both the JS string and its HTML attribute.
async function api(path, opt = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), path.includes('/test') ? 65000 : path.startsWith('/api/usage') ? 60000 : 12000);
  try {
    const r = await fetch(path, { ...opt, headers: { 'Content-Type': 'application/json', ...opt.headers }, signal: controller.signal, cache: 'no-store' });
    const j = await r.json();
    if (!r.ok) { const error = new Error(j.error || `HTTP ${r.status}`); error.status = r.status; throw error; }
    return j;
  } finally { clearTimeout(timer); }
}
function toast(msg, cls = '') {
  const t = $('toast'); t.textContent = msg; t.className = cls; t.style.display = 'block';
  clearTimeout(t._h); t._h = setTimeout(() => t.style.display = 'none', msg.length > 65 ? 10000 : 4500);
}
// 备份保留池轮换这类"操作成功、但有东西被清出池了"的结果。既不能塞进 ok 里让人以为万事大吉,
// 也不该用 err 吓人(配置确实写成功了)。停留时间放宽:池满时这条会带上好几个文件名。
function warnToast(msg) {
  const t = $('toast'); t.textContent = msg; t.className = 'warn'; t.style.display = 'block';
  clearTimeout(t._h); t._h = setTimeout(() => t.style.display = 'none', 12000);
}
// 写入配置的接口会把备份池轮换一并带回来(mixrouter.js 的 backupWithWatch → 响应体 warnings)。
// 有轮换就把那句话并进同一条提示再显示,而不是单独再弹一条——同一个 #toast 只能显示一条,
// 后弹的会把"已写入配置"顶掉,用户看到的就是"操作失败了"。
function toastWithBackupWarnings(okMsg, res) {
  const w = res && Array.isArray(res.warnings) ? res.warnings : [];
  if (w.length) warnToast(`${okMsg}\n${w.join('\n')}`);
  else toast(okMsg, 'ok');
}
// ---- 全站数字格式(概览、侧栏、诊断、会话共用;同一个数在不同页面必须长得一样) ----
// 没有这个数(null / '' / NaN)一律「—」;真正的 0 才写 0。数字与单位之间不加空格。
const finiteOrNull = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
// Tokens:<1000 写整数;之后 K/M/B 保留 3 位有效数字(1.23K / 12.3K / 123K / 886M / 9.59B)。
// 进位到 1000 时升一档,不写成「1000K」。
const fmtTok = v => {
  const n = finiteOrNull(v);
  if (n === null) return '—';
  if (Math.abs(n) < 1000) return String(Math.round(n));
  let i = 0, x = n;
  while (Math.abs(x) >= 1000 && i < 3) { x /= 1000; i++; }
  if (Math.abs(Number(x.toPrecision(3))) >= 1000 && i < 3) { x /= 1000; i++; }
  // B 是最高一档:再大就写整数,不让 toPrecision 吐出「1.00e+3B」。
  const t = x.toPrecision(3);
  return (t.includes('e') ? String(Math.round(x)) : t) + ['', 'K', 'M', 'B'][i];
};
const fmtCount = v => { const n = finiteOrNull(v); return n === null ? '—' : Math.round(n).toLocaleString('en-US'); };
// 百分比(入参 0–100)保留一位;非 0 但不到 0.1 写「<0.1%」,差一点到 100 写「>99.9%」(缓存命中常见),
// 整 0 / 整百不带小数。
const fmtPct = v => {
  const n = finiteOrNull(v);
  if (n === null) return '—';
  if (n === 0 || n === 100) return n + '%';
  if (n > 0 && n < 0.1) return '<0.1%';
  if (n >= 99.95 && n < 100) return '>99.9%';
  return n.toFixed(1) + '%';
};
// 字节按 1024 进制:512B / 12.3KB / 1.2MB / 3.4GB;KB 起一律一位小数。
// 和 fmtTok 一样,四舍五入到 1024 就进到下一档:1048064 写 1.0MB,不写 1024KB。
const fmtBytes = v => {
  const n = finiteOrNull(v);
  if (n === null) return '—';
  if (n < 1023.5) return Math.round(n) + 'B';
  let i = 0, x = n;
  while (x >= 1023.5 && i < 3) { x /= 1024; i++; }
  return x.toFixed(1) + ['B', 'KB', 'MB', 'GB'][i];
};
// 时延:840ms / 1.2s / 1m05s / 1h 00m(满 1 小时与 fmtUp 同写法)。0 与负数是「没测到」,不拿 0 冒充极快。
// 首响应耗时(ttfb_ms)= 上游响应头到达的时间,不是首个 token。
// 函数体必须自给自足:用量页测试只从本文件抽 fmtRate / fmtTtfb 两段定义来跑,引用别的顶层名会 ReferenceError。
const fmtTtfb = v => {
  const ms = v === null || v === undefined || v === '' ? NaN : Number(v);
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (ms < 999.5) return Math.round(ms) + 'ms';
  if (ms < 59950) return (ms / 1000).toFixed(1) + 's';
  const s = Math.round(ms / 1000);
  if (s < 3600) return Math.floor(s / 60) + 'm' + String(s % 60).padStart(2, '0') + 's';
  return `${Math.floor(s / 3600)}h ${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}m`;
};
const fmtDur = fmtTtfb;
// 单条请求的派生指标。分母为 0 / 没测到一律显示「—」,不拿 0 冒充「极快」或「没命中」。
const fmtRate = l => {
  let tps;
  if (Object.hasOwn(l, 'speed_tps')) {
    const value = l.speed_tps;
    tps = value === null || value === undefined || value === '' ? NaN : Number(value);
  } else {
    const out = Number(l.out), ms = Number(l.ms);
    if (!Number.isFinite(out) || !Number.isFinite(ms) || ms <= 0 || out <= 0) return '—';
    tps = out * 1000 / ms;
  }
  if (!Number.isFinite(tps) || tps <= 0) return '—';
  return (tps >= 100 ? Math.round(tps) : tps.toFixed(1)) + 'tok/s';
};
// 缓存读没记录是「—」,记录为 0 才写 0;命中率 = 缓存读 / (缓存读 + 新输入)。
const cacheHitText = l => {
  const read = finiteOrNull(l.cache_read), input = finiteOrNull(l.in) || 0;
  if (read === null || !(read + input)) return '—';
  return `${fmtTok(read)} · ${fmtPct(read * 100 / (read + input))}`;
};
// 运行时长只给两级:45s / 21m 54s / 3h 12m / 2d 4h。小时档分钟补零(1h 00m),与 fmtDur 满 1 小时的写法一致。
const fmtUp = v => {
  const n = finiteOrNull(v);
  if (n === null) return '—';
  const s = Math.max(0, Math.floor(n));
  if (s < 60) return s + 's';
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor(s % 86400 / 3600)}h`;
};
// 时间点:今天 HH:mm:ss,今年 MM-DD HH:mm,更早 YYYY-MM-DD;完整时间用 fmtFullTime 放 title。
const fmtFullTime = t => {
  const d = t instanceof Date ? t : new Date(t);
  if (t == null || t === '' || Number.isNaN(d.getTime())) return '—';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const fmtWhen = t => {
  const full = fmtFullTime(t);
  if (full === '—') return full;
  const d = t instanceof Date ? t : new Date(t), now = new Date();
  if (d.toDateString() === now.toDateString()) return full.slice(11);
  return d.getFullYear() === now.getFullYear() ? full.slice(5, 16) : full.slice(0, 10);
};
// 「今日请求」来自 /api/state 的 stats(本地日历日)。exact === true 才是全天精确数;否则计数从 since
// (ISO,服务启动或日志可读的起点)开始,没有 since 就只覆盖本次运行。不是全天时数字照常显示,
// 旁边注明起点,title 写清不是全天、全天总数去哪看。
function todayView(stats) {
  const since = stats.since ? new Date(stats.since) : null;
  const sinceOk = !!since && !Number.isNaN(since.getTime());
  // 起点在今天写 HH:mm,跨天(服务从昨天跑到今天、日志起点更早)写 MM-DD HH:mm。
  const hm = !sinceOk ? '' : since.toDateString() === new Date().toDateString() ? fmtFullTime(since).slice(11, 16) : fmtFullTime(since).slice(5, 16);
  const scope = stats.exact === true ? '' : hm ? `自 ${hm} 起` : '本次运行';
  return {
    reqs: fmtCount(stats.reqs), scope,
    reqsTitle: stats.exact === true ? '今天（本地日历日）全天的请求数'
      : `不是全天计数：只统计${hm ? ' ' + fmtFullTime(since) + ' 之后' : '本次运行以来'}的请求，今天更早的请求不在内；全天总数看「用量统计」`,
    inTok: fmtTok(stats.inTok), outTok: fmtTok(stats.outTok),
    tokNote: scope ? `；${scope}，不是全天` : '',
  };
}

// Dialogs share Escape, focus containment and restoration, including destructive confirmations.
function showDialog(id, focusId) {
  if (activeDialog) return;
  returnFocus = document.activeElement;
  activeDialog = $(id);
  activeDialog.classList.add('show');
  $('sidebar').inert = true; $('workspace').inert = true;
  document.body.style.overflow = 'hidden';
  $(focusId).focus({ preventScroll: true });
}
function hideDialog() {
  if (!activeDialog) return;
  activeDialog.classList.remove('show'); activeDialog = null;
  $('sidebar').inert = false; $('workspace').inert = false;
  document.body.style.overflow = '';
  const target = returnFocus?.isConnected ? returnFocus : $('tab-' + curApp);
  target.focus({ preventScroll: true }); returnFocus = null;
}
function askConfirm(title, message, action = '确认') {
  if (activeDialog) return Promise.resolve(false);
  $('confirm-title').textContent = title; $('confirm-text').textContent = message; $('confirm-ok').textContent = action;
  return new Promise(resolve => { confirmResolve = resolve; showDialog('confirm-mask', 'confirm-cancel'); });
}
function finishConfirm(result) { const resolve = confirmResolve; confirmResolve = null; hideDialog(); if (resolve) resolve(result); }
document.addEventListener('keydown', e => {
  if (!activeDialog) return;
  if (e.key === 'Escape') { e.preventDefault(); if (confirmResolve) finishConfirm(false); else closeModal(); return; }
  if (e.key !== 'Tab') return;
  const items = [...activeDialog.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]')].filter(el => el.getClientRects().length);
  const first = items[0], last = items[items.length - 1];
  if (!first) { e.preventDefault(); activeDialog.querySelector('.modal').focus(); }
  else if (e.shiftKey && (document.activeElement === first || !items.includes(document.activeElement))) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (document.activeElement === last || !items.includes(document.activeElement))) { e.preventDefault(); first.focus(); }
});
document.addEventListener('focusin', e => {
  if (activeDialog && !activeDialog.contains(e.target)) activeDialog.querySelector('.modal').focus();
});
// 模型发现的请求入口(地址/Key/协议/直连)一变:在途响应作废,已取到的候选也清掉,需重新获取。
for (const id of ['m-base', 'm-key', 'm-wire', 'm-wire-claude', 'm-direct', 'm-proxy-url']) {
  for (const event of ['input', 'change']) $(id)?.addEventListener(event, () => invalidateDiscovery());
}
// 「直连上游」与「出站代理」互斥:前者是退出隧道,后者是强制走隧道,同时给服务端只能回 400。
// 这里只在两样都填上时提醒一句,不替用户清空任何一边——清哪边都等于替他决定这条渠道走直连还是走代理。
$('m-direct')?.addEventListener('change', () => {
  if ($('m-direct').checked && $('m-proxy-url').value.trim()) toast('填写出站代理时，请取消「绕过出站代理」', 'err');
});

function setConnection(connected, error = '') {
  const changed = online !== connected;
  online = connected; document.body.dataset.connection = connected ? 'online' : 'offline';
  // 焦点在表格里时轮询不会重绘;只更新禁用状态,保留当前焦点。
  $('sess-body').querySelectorAll('.sess-acts .danger, .sess-bind').forEach(control => {
    control.disabled = !connected;
  });
  if (typeof updateSessionBindingActions === 'function') updateSessionBindingActions();
  $('connection-label').textContent = connected ? '控制台已连接' : '控制台离线';
  $('connection-banner').classList.toggle('show', !connected);
  // 浏览器给的网络错误是英文内部文案(Failed to fetch / Load failed / AbortError):主文案换成人话,原文进 title。
  // 服务端自己的中文说明(如「状态数据不完整」)原样当主文案;HTTP 码、JSON 解析错误这类只进 title。
  const reason = !error ? '' : /failed to fetch|networkerror|load failed/i.test(error) ? '连不上本机服务' : /abort/i.test(error) ? '请求超时'
    : /[一-鿿]/.test(error) ? error : '状态读取失败';
  $('connection-message').textContent = connected ? '' : `控制台离线${reason ? '：' + reason : ''}。${lastSync ? '数据停在 ' + fmtWhen(lastSync) + ' 的最后快照，运行时长和指标不再更新' : '尚无可用快照'}；每 5 秒自动重试，压缩草稿仍保留。`;
  $('connection-message').setAttribute('title', !connected && error ? (lastSync ? fmtFullTime(lastSync) + ' · ' : '') + error : '');
  $('new-provider').disabled = !state;
  // 缺渠道或模型名时保存必被拦下,按钮直接禁用,不让人点了才看到报错;草稿与上次载入一致时也没有可保存的(和 #save-window 同一口径)。
  $('save-compact').disabled = !connected || !compactState() || !compactRouteEditable() || savingCompact || !compactDraft?.provider || !compactDraft.model?.trim()
    || compactUnchanged();
  $('save-window').disabled = !connected || !windowSnapshot || !windowDirty || savingWindow || !!windowLoadTask;
  renderCodexCompact();
  if (typeof renderBotsModels === 'function') renderBotsModels();
  if (connected && view === 'providers' && typeof loadBotsModels === 'function') loadBotsModels(false);
  // 诊断与方案页在首次进入时可能还没连上 /api/state:连接恢复后补一次初始读取。
  // 两个模块各自用 loaded/loading 去重,不会因此变成轮询。
  if (changed && typeof insightsUpdateControls === 'function') insightsUpdateControls();
  if (changed && typeof profilesRender === 'function') profilesRender();
  if (connected && view === 'insights' && typeof insightsSetVisible === 'function') insightsSetVisible(true);
  if (connected && view === 'profiles' && typeof profilesSetVisible === 'function') profilesSetVisible(true);
  if (typeof renderPiConfig === 'function') renderPiConfig();
  if (connected && view === 'pi' && typeof loadPiConfig === 'function') loadPiConfig(false);
  if (changed && state) renderSlots(true);
}
function renderOverview() {
  const stats = state.stats || {}, today = todayView(stats);
  $('ver').textContent = state.version ?? '—';
  // 端口与进程号是标识符,不加千分位。计数用千分位,tokens 用缩写并把完整数字放 title。
  $('st-proxy').textContent = state.proxy_port ?? '—'; $('st-ui').textContent = state.ui_port ?? '—';
  $('st-up').textContent = fmtUp(state.uptime_s);
  $('st-req').textContent = today.reqs; $('st-req').setAttribute('title', today.reqsTitle);
  $('st-req-scope').textContent = today.scope;
  $('st-tok').textContent = today.inTok + ' / ' + today.outTok;
  $('st-tok').setAttribute('title', `输入 ${fmtCount(stats.inTok)} / 输出 ${fmtCount(stats.outTok)}${today.tokNote}`);
  for (const app of Object.keys(APPS)) {
    const count = providers(app).length;
    $('count-' + app).textContent = count;
    $('tab-' + app).setAttribute('aria-label', `${APPS[app].label}，${count} 个渠道`);
  }
}
// 侧栏两个客户端入口的状态点:实心 = 已写入配置,空心环 = 还没接。只读 liveFacts,不另判一套。
// 提示放在链接上而不是那个 aria-hidden 的点上——点对读屏是不可见的,提示挂那里等于没有。
function syncClientDots() {
  for (const link of document.querySelectorAll('nav a[data-app]')) {
    const f = liveFacts(link.dataset.app);
    const configured = !!(f.healthy && f.lv?.base_url);
    link.dataset.conn = configured ? 'on' : 'off';
    link.setAttribute('title', configured ? '已写入客户端配置' : '尚未接入客户端');
  }
}
// Polling preserves drafts; option lists update only when their available choices change.
function refresh() {
  if (refreshTask) return refreshTask;
  // 本机一次读取通常几十毫秒:立刻禁用会让顶栏按钮每 5 秒闪一下。超过 300ms 才进入「刷新中…」。
  const btn = $('refresh-btn'); let idleLabel = null;
  const busy = setTimeout(() => { idleLabel = btn.textContent; btn.disabled = true; btn.textContent = '刷新中…'; }, 300);
  const codexRevision = codexSlotRevision;
  refreshTask = (async () => {
    try {
      const next = await api('/api/state');
      if (!next.providers || !next.current || !next.live) throw new Error('状态数据不完整');
      // 轮询若早于刚完成的热更新,保留 PUT 返回的 Codex 状态,下轮再读最新快照。
      if (state && codexRevision !== codexSlotRevision) {
        if (state.slots) next.slots = { ...next.slots, codex: state.slots.codex };
        next.live.codex = state.live.codex;
      }
      // 首次非空修订是本页已加载的基线;后续变化只提示,不自动刷新或打断草稿。
      const uiRevision = typeof next.ui_revision === 'string' ? next.ui_revision.trim() : '';
      if (uiRevision && loadedUiRevision === null) loadedUiRevision = uiRevision;
      $('ui-update-banner').classList.toggle('show', !!uiRevision && uiRevision !== loadedUiRevision);
      state = next; lastSync = new Date();
      if (compactState() && !compactDraft) loadCompactDraft();
      renderCompactCurrent(); renderCompactEditor({ refreshOnly: true });
      renderOverview(); setConnection(true); updateCompactStatus(); renderSlots();
      // 概览在 setConnection 之后渲染:客户端状态那三行要读 online(liveFacts 的口径),
      // 早一步渲染就会把一次成功的刷新说成"待确认"。
      renderOverviewPage();
      loadOverviewUsage();
      if (view === 'providers' || view === 'pi') renderProviders();
      // 保留会话搜索框和行内按钮的键盘焦点。
      const editingSession = $('sess-body').contains(document.activeElement) || document.activeElement === $('sess-search');
      if (view === 'sessions' && !activeDialog && !editingSession) renderSessions();
      return true;
    } catch (e) {
      setConnection(false, e.message);
      // 离线时概览与渠道页都要重画:它们显示的"客户端接入状态"按 online 判断,
      // 不重画就会留着上一份快照说"已写入配置",而连接横幅同时在说离线。
      renderOverviewPage(); renderSlots();
      if (view === 'providers' || view === 'pi') renderProviders();
      // 会话表的「配置 Key / 槽位」「解绑」和绑定下拉按 online 禁用,离线时同样要重画一次;编辑守卫与上面相同。
      const editingSession = $('sess-body').contains(document.activeElement) || document.activeElement === $('sess-search');
      if (view === 'sessions' && !activeDialog && !editingSession) renderSessions();
      return false;
    }
    finally {
      clearTimeout(busy); refreshTask = null;
      btn.disabled = false; if (idleLabel !== null) btn.textContent = idleLabel;
    }
  })();
  return refreshTask;
}
const VIEWS = ['overview', 'usage', 'providers', 'pi', 'compact', 'sessions', 'diagnostics', 'settings', 'insights', 'profiles'];
const VIEW_LABELS = { overview: '概览', usage: '用量统计', providers: '渠道与 Key', pi: 'Pi', compact: '压缩设置', sessions: '会话', diagnostics: '诊断', settings: '设置与备份', insights: '模型与上下文', profiles: '模型方案' };
// 切视图只有这一条路径。原先 nav 的 onclick 里写着全部逻辑,gotoLogs() 只能去"点"那个 <a>
// ——视图一改名,选择器返回 null,.click() 就当场抛 TypeError(会话页的「日志」按钮变成死按钮,
// 而且没有任何提示)。抽成函数后,程序化切换不再依赖导航项是否存在。
function syncViewNav() {
  document.querySelectorAll('nav a').forEach(x => {
    const on = x.dataset.view === view && (!x.dataset.app || x.dataset.app === curApp);
    x.classList.toggle('active', on);
    if (on) x.setAttribute('aria-current', 'page'); else x.removeAttribute('aria-current');
  });
}
function showView(name) {
  if (!VIEWS.includes(name)) return;
  view = name;
  if (typeof mountProviderLibrary === 'function') mountProviderLibrary();
  syncViewNav();
  // 少一个视图节不该把整个切换炸掉(拿不到就跳过),但它必须是"看得见的少",不是静默错位。
  for (const v of VIEWS) { const el = $('view-' + v); if (el) el.style.display = v === view ? '' : 'none'; }
  $('breadcrumb-view').textContent = VIEW_LABELS[view];
  if (view === 'diagnostics') { changeLogsScope(); loadStats(); restartLogsTimer(); } else { clearInterval(logsTimer); logsTimer = null; }
  // 用量页自己管轮询与在途请求:离开时停表,回来时立刻拉一次(切页不重复初始化筛选)。
  if (typeof usageSetVisible === 'function') usageSetVisible(view === 'usage');
  if (view === 'usage' && typeof renderUsage === 'function') renderUsage();
  // 模型诊断与模型方案只在进入本页时补一次初始读取,之后靠各自页内的手动刷新;
  // 没有轮询,也不会在别的页面后台拉取。模块不存在时(例如只加载 app.js 的测试)直接跳过。
  if (typeof insightsSetVisible === 'function') insightsSetVisible(view === 'insights');
  if (typeof profilesSetVisible === 'function') profilesSetVisible(view === 'profiles');
  if (view === 'pi' && typeof renderPiConfig === 'function') renderPiConfig();
  if (view === 'providers' || view === 'pi') {
    renderProviders(); ensureHealth();
    if (view === 'providers' && typeof loadBotsModels === 'function') loadBotsModels(false);
  }
  if (view === 'sessions') renderSessions();
  // 压缩页进入时才去读磁盘窗口(默认「用户全局」层);已读过且有草稿时不重读,免得覆盖草稿。
  if (view === 'compact' && !windowSnapshot && !windowLoadTask) loadCompactWindow();
  // 设置页按页面进入时机读取,且各自独立失败:
  // 健康端点挂了不会连累备份清点,反之也一样(每个 load* 自带 try/catch)。
  if (view === 'settings') {
    if (typeof loadImageSlim === 'function') loadImageSlim();
    if (!backupsLoaded) loadBackups();
    ensureHealth();
    // **不自动跑预览**:模型名留空时服务端按契约回 503 "暂无可用落点",浏览器会把这条 503
    // 记成一条控制台错误 —— 每次进设置页都刷一条,看着像页面坏了,其实只是"还没填模型"。
    // 预览本来就是"按你填的模型预测落点",没有模型就没有可解释的东西;交给下面的「解释一次」
    // 按钮与输入框回车(两者都调 loadPreview),用户想看图就点一下。
  }
  // 外壳(URL / 抽屉)是可选的:没有 workspace 模块时这里什么都不做,默认视图仍是概览。
  if (typeof workspaceViewChanged === 'function') {
    try { workspaceViewChanged(view); } catch (e) { console.error(e); }
  }
  refresh();
}
// 健康快照按需读取一次。渠道卡片与设置页都要它,两处共用同一个入口 —— 每次切视图都再打一遍
// 没有意义;而在 renderProviders 里读会更糟,那是 5 秒轮询调用的。
// 读失败不会重试到天荒地老:liveHealth 仍是 null、healthTask 已清空,下次用户切页时才再试一次。
function ensureHealth() {
  if (liveHealth || healthTask) return healthTask;
  healthTask = Promise.resolve(loadHealth()).finally(() => { healthTask = null; });
  return healthTask;
}
document.querySelectorAll('nav a').forEach(a => a.onclick = e => {
  e.preventDefault();
  // 外壳一次性更新视图与客户端,避免一次点击写入两条中间 URL 历史。
  if (typeof window.workspaceNavigate === 'function') {
    try { window.workspaceNavigate(a.dataset.view, a.dataset.app); return; } catch (err) { console.error(err); }
  }
  if (a.dataset.app) setApp(a.dataset.app);
  showView(a.dataset.view);
});
function setApp(app) {
  if (!APPS[app]) return;
  if (app !== curApp) showProviderPane('library');
  curApp = app;
  syncViewNav();
  for (const key of Object.keys(APPS)) { const tab = $('tab-' + key); tab.classList.toggle('active', key === app); tab.setAttribute('aria-selected', String(key === app)); tab.tabIndex = key === app ? 0 : -1; }
  $('agent-panel').setAttribute('aria-labelledby', 'tab-' + app);
  renderProviders(); renderSlots();
  if (typeof loadBotsModels === 'function') loadBotsModels(false);
  if (typeof workspaceAppChanged === 'function') {
    try { workspaceAppChanged(app); } catch (e) { console.error(e); }
  }
}
document.querySelector('.apptabs').addEventListener('keydown', e => {
  const keys = Object.keys(APPS); let i = keys.indexOf(curApp);
  if (e.key === 'ArrowRight') i = (i + 1) % keys.length;
  else if (e.key === 'ArrowLeft') i = (i + keys.length - 1) % keys.length;
  else if (e.key === 'Home') i = 0; else if (e.key === 'End') i = keys.length - 1; else return;
  e.preventDefault(); setApp(keys[i]); $('tab-' + keys[i]).focus();
});
