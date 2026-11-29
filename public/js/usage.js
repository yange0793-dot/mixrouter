'use strict';
// 用量统计页。与 app.js 共用同一个 realm(classic script,不是 ESM):只声明本页自己的
// 变量与函数,不重复声明 `$` / `esc` / `toast` / `view` 和 app.js 的 fmt* 格式函数
// (重复声明会当场报错,这是安全网)。
//
// 数据来自 GET /api/usage?dashboard=1:磁盘 logs/requests.jsonl + 内存环,按本地时区分桶。
// dashboard 扩展给出 daily / records / facets / coverage;所有统计共用同一次查询与筛选。
// 请求明细默认只分页展示最新 1000 条,可切换保留历史;统计仍覆盖全部命中行,不被明细窗口截断。
//
// 几条容易做错的边界,这里都写死:
//   1) 日期字符串是本地日期('YYYY-MM-DD')。**不**走 new Date('YYYY-MM-DD')(那是 UTC
//      午夜),一律拆年月日再拼本地 Date —— 否则负时区会整体差一天;
//   2) 轮询与筛选共用 seq + AbortController:只有最后一次发起的响应能落地;
//   3) 筛选变了但新结果还没回来(或失败)时,#usage-data-frame 标 data-stale="true",
//      状态行明说「下方是上一次查询的结果」,绝不把旧数据当作新筛选的答案;
//   4) 热力图里「未来 / 未覆盖 / 不在区间」与「区间内确实没有请求」是四种不同状态:
//      只有最后一种才是 0,其余三种不许画成 0,也不许悄悄留白让人误读。

const USAGE_PREF_KEY = 'mixr.usage.prefs';
const USAGE_RANGE_LABELS = { today: '今天', '24h': '近 24 小时', '7d': '近 7 天', '30d': '近 30 天', all: '全部', custom: '自定义日期' };
const USAGE_METRIC_LABELS = { tokens: 'Tokens', reqs: '请求' };
const USAGE_TABS = ['requests', 'providers', 'models'];
const USAGE_APP_LABELS = { claude: 'Anthropic', codex: 'OpenAI', pi: 'Pi' };
const USAGE_TIMING_SCOPES = { 'codex-local': '客户端', 'claude-local': '客户端', 'dsh-local': '阶段' };
const USAGE_WEEKDAY_CHARS = ['日', '一', '二', '三', '四', '五', '六'];
const USAGE_DETAIL_HEAD = {
  requests: ['时间', '协议组', '供应商', '模型', '新增输入', '输出', '缓存读取', '状态', '延迟', '输出 TPS', '首流事件', 'HTTP 首响应', '生成 TPS', '吞吐 TPM'],
  providers: ['供应商', '请求', '新增输入', '输出', '缓存读取', '缓存命中率'],
  models: ['模型', '请求', '新增输入', '输出', '缓存读取', '缓存命中率'],
};
const USAGE_REQUEST_KEYS = ['ts', 'app', 'provider', 'model', 'in', 'out', 'cache_read', 'status', 'latency', 'speed_tps', 'first_event_ms', 'ttfb_ms', 'decode_tps', 'speed_tpm'];
const USAGE_OPTIONAL_COLUMNS = ['first_event_ms', 'ttfb_ms', 'decode_tps', 'speed_tpm'];
const USAGE_SORT_LABELS = { ts: '时间', in: '新增输入', out: '输出', cache_read: '缓存读取', ms: '总耗时', first_event_ms: '首流事件', speed_tps: '输出 TPS', ttfb_ms: 'HTTP 首响应', ttft_ms: '首内容', decode_tps: '生成 TPS', speed_tpm: '吞吐 TPM' };
const USAGE_WEEK_COUNT = 53;
const USAGE_MAX_EXPAND = 8;
// 格子与 usage.css 的 --usage-cell-max / --usage-gap / 星期列宽同值。
// 短历史不补空白列;长历史压小格子或在自己的容器内横向滚动。
const USAGE_HEAT_CELL_MAX = 18;
const USAGE_HEAT_CELL_MIN = 9;
const USAGE_HEAT_GAP = 3;
const USAGE_HEAT_LABEL_W = 18 + 8;
const USAGE_HEAT_SPARSE_CELL = 13;

// 页面状态只在这里一处。`data` 是上次成功读取的响应;失败时保留旧数据并标 stale。
const usageState = {
  range: 'today', app: '', provider: '', model: '', status: '', statusCode: '', search: '',
  timing: 'provider',
  from: '', to: '', sort: 'ts', order: 'desc', density: 'compact', hiddenColumns: [...USAGE_OPTIONAL_COLUMNS], analyticsOpen: false, searchTimer: null,
  metric: 'tokens', interval: 60, tab: 'requests', recordsScope: 'recent', limit: 50, offset: 0, pageAgg: 0,
  data: null, shownQuery: '', pendingQuery: '',
  inited: false, visible: false, timer: null, timingTimer: null, controller: null, seq: 0, lastSync: 0, busy: false,
  heatExpanded: 0, heatDate: null, heatFocus: false, heatKeyMode: false,
  heatSig: '', heatModel: null, heatLive: null, dailyRefs: null, heatFit: 0,
  legendResolved: false, legendHost: null, legendExtra: null,
  sourceOpen: false, trendRefs: null, trendRows: [], trendIndex: 0,
};

// ---- 数值格式 -------------------------------------------------------------
// null / undefined / '' 一律当「没有这个数」—— Number(null) 是 0,直接塞进 Number.isFinite
// 会让「没有数据」显示成 0,看起来像真的发生过请求。
const usageNum = value => (value === null || value === undefined || value === ''
  ? null : (Number.isFinite(Number(value)) ? Number(value) : null));
// 显示格式全部用 app.js 的全站格式函数(fmtTok / fmtCount / fmtPct / fmtWhen / fmtFullTime /
// fmtRate / fmtTtfb):同一个数在概览、诊断、会话和本页长得一样。本页只补 title 与百分比换算。
// 缩写过的 token 数在 title 里给完整千分位;小于 1000 本来就是完整数字,不加 title。
const usageTokTitle = value => {
  const n = usageNum(value);
  return n !== null && Math.abs(n) >= 1000 ? ` title="${fmtCount(n)}"` : '';
};
// cache_hit_rate 是 0–1 的比例,fmtPct 要 0–100;缺失仍然是「—」,不乘成 0。
const usageRatio = value => {
  const n = usageNum(value);
  return fmtPct(n === null ? null : n * 100);
};
const usagePad = value => String(value).padStart(2, '0');

// ---- 本地日期(不走 UTC) ---------------------------------------------------
// 'YYYY-MM-DD' → {y,m,d}。只认字符串前缀,避免把日志里的脏字符串当日期。
function usageParseDayKey(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(key == null ? '' : key));
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return { y, m, d };
}
function usageDayDate(key) {
  const parts = usageParseDayKey(key);
  return parts ? new Date(parts.y, parts.m - 1, parts.d) : null;
}
function usageDayKey(date) {
  return `${date.getFullYear()}-${usagePad(date.getMonth() + 1)}-${usagePad(date.getDate())}`;
}
function usageAddDays(date, days) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}
// ISO 时间戳 → 浏览器本地日期键。scope / coverage 都是 UTC ISO,先落到本地再取日期。
function usageLocalDayKey(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  return usageDayKey(new Date(ms));
}
// Monday = 0 … Sunday = 6。JS 的 getDay() 是 Sunday = 0。
const usageMondayIndex = date => (date.getDay() + 6) % 7;

// 偏好只存区间/指标/间隔/协议组与来源说明的开合。供应商与模型是动态清单,存了下次也可能不存在。
function usageLoadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(USAGE_PREF_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return;
    if (USAGE_RANGE_LABELS[raw.range]) usageState.range = raw.range;
    if (Object.hasOwn(USAGE_METRIC_LABELS, raw.metric)) usageState.metric = raw.metric;
    if ([0, 30, 60, 300].includes(Number(raw.interval))) usageState.interval = Number(raw.interval);
    if (['', 'claude', 'codex', 'pi'].includes(raw.app)) usageState.app = raw.app;
    if (typeof raw.source === 'boolean') usageState.sourceOpen = raw.source;
    if ([25, 50, 100, 200].includes(raw.limit)) usageState.limit = raw.limit;
    if (['compact', 'comfortable'].includes(raw.density)) usageState.density = raw.density;
    if (Array.isArray(raw.hiddenColumns)) usageState.hiddenColumns = [...new Set([
      ...raw.hiddenColumns.filter(key => USAGE_REQUEST_KEYS.includes(key) && !['ts', 'model'].includes(key)),
      ...(raw.columnsVersion === 3 ? [] : USAGE_OPTIONAL_COLUMNS),
    ])];
    if (Object.hasOwn(USAGE_SORT_LABELS, raw.sort)) usageState.sort = raw.sort;
    if (['asc', 'desc'].includes(raw.order)) usageState.order = raw.order;
    if (typeof raw.analytics === 'boolean') usageState.analyticsOpen = raw.analytics;
    if (['provider', 'local'].includes(raw.timing)) usageState.timing = raw.timing;
    if (usageParseDayKey(raw.from) && usageParseDayKey(raw.to) && raw.from <= raw.to) {
      usageState.from = raw.from;
      usageState.to = raw.to;
    } else if (usageState.range === 'custom') usageState.range = 'today';
  } catch { /* 隐私模式/配额满:偏好读不到就用默认值,页面照常工作 */ }
}
function usageSavePrefs() {
  try {
    localStorage.setItem(USAGE_PREF_KEY, JSON.stringify({
      range: usageState.range, metric: usageState.metric,
      interval: usageState.interval, app: usageState.app, source: usageState.sourceOpen,
      limit: usageState.limit, density: usageState.density, hiddenColumns: usageState.hiddenColumns, columnsVersion: 3,
      sort: usageState.sort, order: usageState.order, analytics: usageState.analyticsOpen,
      from: usageState.from, to: usageState.to, timing: usageState.timing,
    }));
  } catch { /* 同上:存不下不影响本页 */ }
}

// ---- 查询 -----------------------------------------------------------------
// 所有控件(时间区间 / 协议组 / 供应商 / 模型 / 状态)都进同一个查询串,服务端按同一批行
// 计算卡片、daily、records 与聚合表。records_scope 与 offset/limit 只决定请求明细窗口及分页。
function usageQuery() {
  const q = new URLSearchParams();
  q.set('dashboard', '1');
  q.set('range', usageState.range);
  if (usageState.range === 'custom') {
    const end = usageDayDate(usageState.to);
    end.setDate(end.getDate() + 1);
    q.set('from', usageDayDate(usageState.from).toISOString());
    q.set('to', new Date(end.getTime() - 1).toISOString());
  }
  if (usageState.app) q.set('app', usageState.app);
  // 供应商下拉的值是渠道键(by_channel[].channel),不是显示名:显示名不唯一,
  // 后端按 channel 精确匹配。状态名沿用 provider,index.html 的 onchange 是按这个名字调的。
  if (usageState.provider) q.set('channel', usageState.provider);
  if (usageState.model) q.set('model', usageState.model);
  if (usageState.status) q.set('status', usageState.status);
  if (usageState.statusCode) q.set('status_code', usageState.statusCode);
  if (usageState.search) q.set('search', usageState.search);
  q.set('sort', usageState.sort);
  q.set('order', usageState.order);
  q.set('records_scope', usageState.recordsScope);
  q.set('timing', usageState.timing);
  q.set('offset', String(usageState.offset));
  q.set('limit', String(usageState.limit));
  return q.toString();
}

// ---- 数据读取 -------------------------------------------------------------
// 状态行只在「需要人注意」时出现:读取中、按新筛选重读、失败/超时、仅内存窗口。正常情况下
// 请求数已在卡片、同步时间已在顶栏,不再重复一遍(空文本即隐藏)。
function usageWriteStatus(text, tone = '') {
  const el = $('usage-status');
  if (!el) return;
  el.textContent = text;
  el.hidden = !text;
  if (el.dataset) el.dataset.tone = tone;
  // 样式表用 #usage-status.stale 标失败态;颜色只走 CSS,不在 JS 里写死。
  el.classList.toggle('stale', tone === 'err');
}
function usageSetLastSync(text, ms, timing) {
  const el = $('usage-last-sync');
  if (!el) return;
  let title = ms ? fmtFullTime(ms) : '';
  if (timing) {
    const connections = timing.connections || [];
    const times = connections.map(c => Date.parse(c.synced_at)).filter(Number.isFinite);
    const label = times.length === connections.length ? '后台同步' : '后台部分同步';
    text += '\n' + (!connections.length ? '后台未连接'
      : connections.some(c => c.syncing) ? '后台同步中'
      : times.length ? `${label} ${fmtWhen(Math.min(...times))}` : '后台尚未同步');
    title = `本地读取 ${title}` + connections.map(c =>
      `\n${c.provider}: ${c.synced_at ? fmtFullTime(c.synced_at) : '尚未同步'}`
      + (Number.isFinite(c.cached_rows) ? `; 已缓存 ${fmtCount(c.cached_rows)} 条` : '')
      + (c.error ? `; ${c.error}` : '')).join('');
  }
  el.textContent = text;
  if (el.setAttribute) el.setAttribute('title', title);
}
function usageSetBusy(busy) {
  usageState.busy = !!busy;
  const frame = $('usage-data-frame');
  if (!frame) return;
  frame.setAttribute('aria-busy', busy ? 'true' : 'false');
  if (frame.dataset) frame.dataset.busy = busy ? 'true' : 'false';
}
// 旧数据是不是「当前筛选的答案」。force 用于读取失败:旧数据哪怕同一筛选也过期了。
function usageMarkStale(force) {
  const frame = $('usage-data-frame');
  const changed = !!(usageState.data && usageState.shownQuery && usageState.pendingQuery !== usageState.shownQuery);
  const stale = !!(usageState.data && (force || changed));
  if (frame) {
    if (frame.dataset) frame.dataset.stale = stale ? 'true' : 'false';
    frame.classList.toggle('is-stale', stale);
  }
  const exportButton = $('usage-export');
  if (exportButton) exportButton.disabled = stale || !usageState.data || !usageDetailSlice(usageState.data).rows.length;
  return stale;
}
function usageChartState(state) {
  const holder = $('usage-chart-holder');
  if (holder && holder.dataset) holder.dataset.chart = state;
}
function usageSyncButton(busy) {
  const button = $('usage-sync');
  if (!button) return;
  button.disabled = busy;
  button.textContent = busy ? '同步中…' : '立即同步';
}

// seq 保证只有「最后一次发起」的响应能落地;AbortController 让被取代的请求真正取消。
// 超时与「被新请求取代」必须分开:前者要报错,后者静默丢弃。
async function loadUsage({ automatic = false, timingRefresh = 'auto' } = {}) {
  if (!usageState.inited) usageInitControls();
  const query = usageQuery();
  if (automatic && usageState.busy && usageState.pendingQuery === query) return;
  clearTimeout(usageState.timingTimer);
  usageState.timingTimer = null;
  const seq = ++usageState.seq;
  if (usageState.controller) usageState.controller.abort();
  const controller = new AbortController();
  usageState.controller = controller;
  let timedOut = false;
  const timeoutMs = ['today', '24h'].includes(usageState.range) ? 20000 : 60000;
  const timer = setTimeout(() => {
    timedOut = true;
    try { controller.abort(); } catch { /* 已结束 */ }
  }, timeoutMs);

  usageState.pendingQuery = query;
  usageSyncButton(true);
  usageSetBusy(true);
  if (!usageState.data) usageChartState('loading');
  const stale = usageMarkStale();
  if (!usageState.data) usageWriteStatus('正在读取用量…');
  else if (stale) usageWriteStatus('正在按新筛选读取…下方仍是上一次的结果。', 'warn');

  try {
    let response;
    try {
      response = await fetch('/api/usage?' + query
        + (usageState.timing === 'provider' && timingRefresh !== 'auto' ? '&timing_refresh=' + timingRefresh : ''), {
        signal: controller.signal, cache: 'no-store', headers: { Accept: 'application/json' },
      });
    } catch (e) {
      // fetch 自己抛错 = 连不上本机服务(浏览器给的是 Failed to fetch 这类原文);取消/超时照旧往外抛。
      if (e && e.name === 'AbortError') throw e;
      throw new Error('连不上本机服务');
    }
    let body = null;
    try { body = await response.json(); } catch { /* 非 JSON 由下面统一报错 */ }
    if (!response.ok) throw new Error((body && body.error) || `HTTP ${response.status}`);
    if (!body || typeof body !== 'object') throw new Error('接口返回的不是 JSON 对象');
    if (seq !== usageState.seq) return; // 已被更新的请求取代
    const queryChanged = usageState.shownQuery !== query;
    usageState.data = body;
    usageState.shownQuery = query;
    const records = body && body.dashboard && body.dashboard.records;
    const servedOffset = records ? usageNum(records.offset) : null;
    if (servedOffset !== null) usageState.offset = servedOffset;
    usageState.lastSync = Date.now();
    usageRender(body);
    if (queryChanged && $('usage-detail-panel')) $('usage-detail-panel').scrollTop = 0;
    usageChartState('ready');
    usageMarkStale();
    // 只剩内存窗口时要说出来:这时的数字只是还没落盘的那一段,不是完整历史。
    const warnings = [...(body.scope?.local_usage?.warnings || []), ...(body.scope?.provider_timing?.warnings || [])];
    const noProvider = body.scope?.timing === 'provider' && !body.scope.provider_timing?.connections?.length;
    usageWriteStatus(warnings.length ? `部分数据未同步：${warnings.join('；')}`
      : noProvider ? '尚未连接中转站后台，后台延迟暂无数据。'
      : body.scope?.provider_timing?.connections?.some(c => c.syncing)
        ? '后台计时正在更新，当前显示已同步记录。'
      : body.scope && body.scope.source === 'memory'
        ? '只读到内存窗口(还没有落盘日志),数字不是完整历史。' : '', warnings.length || noProvider ? 'warn' : 'ok');
    usageSetLastSync(`本地读取 ${fmtWhen(usageState.lastSync)}`, usageState.lastSync, body.scope?.provider_timing);
    if (usageState.visible && body.scope?.provider_timing?.connections?.some(c => c.syncing)) {
      usageState.timingTimer = setTimeout(() => {
        usageState.timingTimer = null;
        if (!usageState.visible || document.visibilityState === 'hidden') return;
        loadUsage({ automatic: true, timingRefresh: 'cache' });
      }, 1000);
    }
  } catch (e) {
    if (seq !== usageState.seq) return;
    if (e && e.name === 'AbortError' && !timedOut) return; // 被新请求取代,不是错误
    const reason = timedOut ? `读取超时(${timeoutMs / 1000} 秒未返回)` : (e && e.message ? e.message : '未知错误');
    usageMarkStale(true);
    usageWriteStatus(`用量读取失败:${reason}。${usageState.data
      ? '下方是上一次成功读取的数据,不是当前筛选的结果;' : '还没有任何数据;'}点「立即同步」重试。`, 'err');
    usageSetLastSync(`本地读取失败 ${fmtWhen(Date.now())}`, Date.now(), usageState.data?.scope?.provider_timing);
    if (!usageState.data) usageChartState('error');
  } finally {
    clearTimeout(timer);
    if (seq === usageState.seq) {
      usageSyncButton(false);
      usageSetBusy(false);
      usageState.controller = null;
    }
  }
}

function usageSourceLabel(data) {
  const source = data && data.scope ? data.scope.source : '';
  if (source === 'memory') return '仅内存窗口(还没落盘日志)';
  if (source === 'disk+memory') return '磁盘日志 + 内存窗口';
  if (source === 'gateway+local') return '网关日志 + 客户端本地用量';
  return '本机请求日志';
}

// ---- 控件同步 -------------------------------------------------------------
// 分段按钮 / 标签页 / 下拉的 active 与 aria 只在这里统一改,避免各处漏一个。
function usageSyncChrome() {
  const seg = (selector, attr, value, aria) => {
    document.querySelectorAll(selector).forEach(button => {
      const on = button.getAttribute(attr) === value;
      button.classList.toggle('active', on);
      if (aria) button.setAttribute(aria, String(on));
    });
  };
  seg('.usage-range [data-range]', 'data-range', usageState.range, 'aria-pressed');
  seg('.usage-tabs [data-metric]', 'data-metric', usageState.metric, 'aria-pressed');
  seg('.usage-apps [data-usage-app]', 'data-usage-app', usageState.app, 'aria-pressed');
  document.querySelectorAll('.usage-detail-tabs [data-usage-tab]').forEach(button => {
    const on = button.getAttribute('data-usage-tab') === usageState.tab;
    button.classList.toggle('active', on);
    button.setAttribute('aria-selected', String(on));
    button.setAttribute('tabindex', on ? '0' : '-1');
  });
  const panel = $('usage-detail-panel');
  if (panel) panel.setAttribute('aria-labelledby', 'usage-tab-' + usageState.tab);
  const pairs = [
    ['usage-range-select', usageState.range],
    ['usage-app', usageState.app],
    ['usage-status-filter', usageState.status],
    ['usage-interval', String(usageState.interval)],
    ['usage-status-code', usageState.statusCode], ['usage-search', usageState.search],
    ['usage-page-size', String(usageState.limit)], ['usage-density', usageState.density],
    ['usage-from', usageState.from], ['usage-to', usageState.to],
    ['usage-records-scope', usageState.recordsScope],
    ['usage-timing', usageState.timing],
  ];
  for (const [id, value] of pairs) {
    const el = $(id);
    // 用户正打开着下拉时不要动它的值,否则列表会跳。
    if (el && document.activeElement !== el) el.value = value;
  }
  for (const [id, value] of [['usage-provider', usageState.provider], ['usage-model', usageState.model], ['usage-status-filter', usageState.status], ['usage-status-code', usageState.statusCode]]) {
    const el = $(id);
    const filter = el && el.closest ? el.closest('.usage-filter') : null;
    if (filter) filter.setAttribute('data-active', value ? 'true' : 'false');
  }
  // 「清除筛选」平时只是个安静的次要动作,有筛选时才有边框和强调色:它不该和筛选控件抢注意力。
  const clear = $('usage-clear-filters');
  if (clear) {
    const active = !!(usageState.app || usageState.provider || usageState.model || usageState.status || usageState.statusCode || usageState.search);
    clear.classList.toggle('is-active', active);
    // data-empty 只驱动样式:按钮仍然可点、可聚焦,点空筛选本来就是无操作。
    if (clear.dataset) clear.dataset.empty = active ? 'false' : 'true';
  }
  const dates = $('usage-custom-range');
  if (dates) dates.hidden = usageState.range !== 'custom';
  const recordsWindow = $('usage-records-window');
  if (recordsWindow) recordsWindow.hidden = usageState.tab !== 'requests';
}

function usageInitControls() {
  usageState.inited = true;
  usageLoadPrefs();
  usageApplySourceOpen();
  const analytics = $('usage-analytics');
  if (analytics) analytics.open = usageState.analyticsOpen;
  const columns = $('usage-column-options');
  if (columns) columns.innerHTML = '<legend>请求日志显示列</legend>' + USAGE_REQUEST_KEYS.map((key, index) =>
    `<label><input type="checkbox" data-usage-column="${key}" onchange="setUsageColumn('${key}', this.checked)"${usageState.hiddenColumns.includes(key) ? '' : ' checked'}${['ts', 'model'].includes(key) ? ' disabled' : ''}>${USAGE_DETAIL_HEAD.requests[index]}</label>`).join('');
  usageSyncChrome();
  usageBindFilterSelect();
  usageSchedule();
}

// 轮询把下拉重填成同样的选项会把它收起、滚回顶部。选项串没变就不写 DOM;选项真的变了
// 而用户正开着这个下拉,先记下来,失焦后再应用。
function usageBindFilterSelect() {
  for (const [id, key] of [['usage-provider', 'provider'], ['usage-model', 'model'], ['usage-status-code', 'statusCode']]) {
    const el = $(id);
    if (!el || el._mixrBound) continue;
    el._mixrBound = true;
    el.addEventListener('blur', () => {
      if (!el._mixrPending) return;
      el.innerHTML = el._mixrPending;
      el._mixrOptions = el._mixrPending;
      el._mixrPending = null;
      el.value = usageState[key] || '';
    });
  }
}

// 定时器按当前间隔重建。关掉(0)就只保留手动同步。
function usageSchedule() {
  if (usageState.timer) { clearInterval(usageState.timer); usageState.timer = null; }
  if (!usageState.visible || !usageState.interval) return;
  usageState.timer = setInterval(() => {
    if (document.visibilityState === 'hidden') return; // 看不见就不该占资源
    loadUsage({ automatic: true });
  }, usageState.interval * 1000);
}
// app.js 的 showView 调这个:进入/离开用量页。
function usageSetVisible(on) {
  usageState.visible = !!on;
  if (!on) {
    clearTimeout(usageState.searchTimer);
    clearTimeout(usageState.timingTimer);
    usageState.timingTimer = null;
    if (usageState.timer) { clearInterval(usageState.timer); usageState.timer = null; }
    if (usageState.controller) {
      usageState.seq += 1; // 离开页面后返回的响应一律丢弃
      usageState.controller.abort();
      usageState.controller = null;
    }
    // 被丢弃的请求不会再走 finally,这里自己把忙碌态收掉,回来时不会卡在「同步中…」。
    usageSetBusy(false);
    usageSyncButton(false);
    return;
  }
  usageSchedule();
}
function renderUsage() {
  if (!usageState.inited) usageInitControls();
  else usageSyncChrome();
  loadUsage();
}

// ---- 控件动作 -------------------------------------------------------------
function setUsageRange(range) {
  if (!USAGE_RANGE_LABELS[range] || usageState.range === range) return;
  if (range === 'custom' && !usageState.from) {
    const end = new Date();
    const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 6);
    usageState.from = usageDayKey(start);
    usageState.to = usageDayKey(end);
  }
  usageState.range = range;
  usageState.offset = 0;
  usageState.pageAgg = 0;
  usageState.heatExpanded = 0;
  usageSavePrefs();
  usageSyncChrome();
  loadUsage();
}
function setUsageFilter(key, value) {
  if (!['app', 'provider', 'model', 'statusCode', 'search'].includes(key)) return;
  if (key === 'app' && !['', 'claude', 'codex', 'pi'].includes(value)) return;
  const next = value == null ? '' : String(value);
  if (usageState[key] === next) return;
  usageState[key] = next;
  usageState.offset = 0;
  usageState.pageAgg = 0;
  if (key === 'app') usageSavePrefs();
  usageSyncChrome();
  loadUsage();
}
function setUsageStatus(value) {
  const next = ['ok', 'err', 'unknown'].includes(value) ? value : '';
  if (usageState.status === next) return;
  usageState.status = next;
  usageState.offset = 0;
  usageState.pageAgg = 0;
  usageSyncChrome();
  loadUsage();
}
function clearUsageFilters() {
  // 先取消搜索防抖:输入后 350ms 内点「清除筛选」时,定时器会把刚输入的词又应用回来。
  clearTimeout(usageState.searchTimer);
  if (!usageState.app && !usageState.provider && !usageState.model && !usageState.status && !usageState.statusCode && !usageState.search) {
    if ($('usage-search')) $('usage-search').value = '';
    return;
  }
  usageState.app = '';
  usageState.provider = '';
  usageState.model = '';
  usageState.status = '';
  usageState.statusCode = '';
  usageState.search = '';
  if ($('usage-search')) $('usage-search').value = '';
  usageState.offset = 0;
  usageState.pageAgg = 0;
  usageSavePrefs();
  usageSyncChrome();
  loadUsage();
}
function setUsageMetric(metric) {
  if (!Object.hasOwn(USAGE_METRIC_LABELS, metric) || usageState.metric === metric) return;
  usageState.metric = metric;
  usageSavePrefs();
  usageSyncChrome();
  if (usageState.data) {
    usageRenderHeat(usageState.data);
    usageRenderTrend(usageState.data); // 同一批 series,纯前端重画,不发请求
  }
}
function applyUsageDates(event) {
  event.preventDefault();
  const from = $('usage-from').value, to = $('usage-to').value;
  const message = $('usage-date-error');
  if (!from || !to || from > to) {
    message.textContent = '请选择完整的日期区间，开始日期不能晚于结束日期。';
    return;
  }
  message.textContent = '按本地日期统计，包含结束当天。';
  usageState.from = from;
  usageState.to = to;
  usageState.offset = 0;
  usageState.pageAgg = 0;
  usageState.heatExpanded = 0;
  usageSavePrefs();
  loadUsage();
}
function scheduleUsageSearch() {
  clearTimeout(usageState.searchTimer);
  usageState.searchTimer = setTimeout(() => setUsageSearch(), 350);
}
function setUsageSearch(event) {
  if (event) event.preventDefault();
  clearTimeout(usageState.searchTimer);
  setUsageFilter('search', $('usage-search').value.trim());
}
function setUsageSort(key) {
  if (!Object.hasOwn(USAGE_SORT_LABELS, key)) return;
  usageState.order = usageState.sort === key && usageState.order === 'desc' ? 'asc' : 'desc';
  usageState.sort = key;
  usageState.offset = 0;
  usageSavePrefs();
  loadUsage();
}
function setUsageTiming(timing) {
  if (!['provider', 'local'].includes(timing) || timing === usageState.timing) return;
  usageState.timing = timing;
  usageState.offset = 0;
  usageSavePrefs();
  usageSyncChrome();
  loadUsage();
}
function setUsageRecordsScope(scope) {
  if (!['recent', 'history'].includes(scope) || scope === usageState.recordsScope) return;
  usageState.recordsScope = scope;
  usageState.offset = 0;
  usageSyncChrome();
  return loadUsage();
}
function setUsagePageSize(value) {
  const limit = Number(value);
  if (![25, 50, 100, 200].includes(limit) || limit === usageState.limit) return;
  usageState.limit = limit;
  usageState.offset = 0;
  usageState.pageAgg = 0;
  usageSavePrefs();
  loadUsage();
}
function setUsageDensity(value) {
  if (!['compact', 'comfortable'].includes(value)) return;
  usageState.density = value;
  usageApplyTableSettings();
  usageSavePrefs();
}
function setUsageColumn(key, visible) {
  if (!USAGE_REQUEST_KEYS.includes(key) || ['ts', 'model'].includes(key)) return;
  usageState.hiddenColumns = usageState.hiddenColumns.filter(column => column !== key);
  if (!visible) usageState.hiddenColumns.push(key);
  usageApplyTableSettings();
  usageSavePrefs();
}
function usageApplyTableSettings() {
  const panel = $('usage-detail-panel');
  if (panel) panel.setAttribute('data-density', usageState.density);
  document.querySelectorAll('#usage-detail-table [data-column]').forEach(cell => {
    cell.hidden = usageState.hiddenColumns.includes(cell.getAttribute('data-column'));
  });
  const options = $('usage-column-options');
  if (options) options.disabled = usageState.tab !== 'requests';
}
function setUsageAnalytics(open) {
  if (usageState.analyticsOpen === open) return;
  usageState.analyticsOpen = open;
  usageSavePrefs();
  if (open && usageState.data) {
    usageRenderHeat(usageState.data);
    usageRenderTrend(usageState.data);
  }
}
function usageDrillDown(key, value) {
  usageState.tab = 'requests';
  usageState[key] = value;
  usageState.offset = 0;
  usageState.pageAgg = 0;
  usageSyncChrome();
  loadUsage();
}
const USAGE_BUFFERED_TIMING = '上游未提供完整逐 Token / 推理时间（含隐藏推理），首内容时间和生成 TPS 不可测；晚到工具 Token 不代表此前推理的开始。吞吐 TPS 仍按输出 / 完整模型阶段耗时计算。';
function usageDshOutcome(row) {
  return row.source === 'dsh-local' && ['completed', 'failed', 'cancelled'].includes(row.outcome) ? row.outcome : '';
}
function usageResultLabel(row) {
  const outcome = usageDshOutcome(row);
  if (outcome) return { completed: '成功', failed: '失败', cancelled: '取消' }[outcome];
  if (row.status == null && ['codex-local', 'claude-local', 'dsh-local'].includes(row.source)) return '状态未知';
  return !row.err && !row.err_class && row.status >= 200 && row.status < 400 ? '成功' : '失败';
}
function usageThroughput(row) {
  if (Object.hasOwn(row, 'speed_tps')) return usageNum(row.speed_tps);
  const out = usageNum(row.out), ms = usageNum(row.ms);
  return out !== null && out > 0 && ms !== null && ms > 0 ? out * 1000 / ms : null;
}
function usageThroughputTpm(row) {
  if (Object.hasOwn(row, 'speed_tpm')) return usageNum(row.speed_tpm);
  const tps = usageThroughput(row);
  return tps === null ? null : tps * 60;
}
function usageDecodeTps(row) {
  if (['buffered', 'untimed'].includes(row.timing_quality)) return null;
  if (Object.hasOwn(row, 'decode_tps')) return usageNum(row.decode_tps);
  const out = usageNum(row.out), ms = usageNum(row.decode_ms);
  return out !== null && out > 0 && ms !== null && ms > 0 ? out * 1000 / ms : null;
}
function usageTokenDelay(row) {
  if (row.timing_source === 'provider') return usageNum(row.ttft_ms);
  return ['buffered', 'untimed'].includes(row.timing_quality) ? null : usageNum(row.ttft_ms);
}
function usageDuration(value) {
  const ms = usageNum(value);
  return ms === null || ms < 0 ? '—' : ms === 0 ? '0ms' : fmtDur(ms);
}
function usageTpmText(value) {
  const tpm = usageNum(value);
  return tpm === null || tpm <= 0 ? '—' : (tpm >= 100 ? Math.round(tpm) : tpm.toFixed(1)) + 'tok/min';
}
function usageCsv(data) {
  const slice = usageDetailSlice(data);
  const headers = slice.tab === 'requests'
    ? ['时间', '协议组', '供应商', '模型', '原始模型', '新增输入', '输出', '缓存读取', 'HTTP 状态码', '结果', '总响应时间 ms', 'HTTP 首响应 ms', '请求 ID', '会话', '错误', '来源', '缓存写入', '模型结果', '结束原因', '时间质量', '首流事件 ms', data.scope?.timing === 'provider' ? '后台首字 ms' : '首内容 ms', '生成耗时 ms', '吞吐 TPS', '吞吐 TPM', '生成 TPS', '计时口径', '后台记录 ID', '后台请求 ID', '本地总耗时 ms', '本地首内容 ms']
    : slice.columns;
  const rows = slice.rows.map(row => slice.tab === 'requests'
    ? [fmtFullTime(row.ts), USAGE_APP_LABELS[row.app] || row.app, row.provider, row.model_out || row.model_in, row.model_in,
      row.in, row.out, row.cache_read, row.status, usageResultLabel(row),
      row.ms, row.ttfb_ms, row.request_id, row.session, row.err || row.err_class, row.source || 'gateway', row.cache_write,
      row.outcome, row.finish_reason, row.timing_quality, row.first_event_ms, usageTokenDelay(row),
      ['buffered', 'untimed'].includes(row.timing_quality) ? null : row.decode_ms,
      usageThroughput(row), usageThroughputTpm(row), usageDecodeTps(row),
      row.timing_source === 'provider' ? '中转站后台' : USAGE_TIMING_SCOPES[row.source] || '网关',
      row.provider_timing_id, row.provider_request_id, row.local_ms, row.local_ttft_ms]
    : [slice.tab === 'providers' ? row.name : row.model, row.reqs, row.tokens_in, row.tokens_out, row.cache_read,
      row.tokens_in + row.cache_read > 0 ? row.cache_read / (row.tokens_in + row.cache_read) : '']);
  return '\ufeff' + [headers, ...rows].map(row => row.map(value => {
    const text = String(value ?? '');
    return '"' + (/^[\s]*[=+\-@]/.test(text) ? "'" : '') + text.replace(/"/g, '""') + '"';
  }).join(',')).join('\r\n');
}
function exportUsagePage() {
  if (!usageState.data) return;
  const url = URL.createObjectURL(new Blob([usageCsv(usageState.data)], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `mixrouter-${usageState.tab}-${usageDayKey(new Date())}-page-${usageState.tab === 'requests' ? Math.floor(usageState.offset / usageState.limit) + 1 : usageState.pageAgg + 1}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function setUsageInterval(value) {
  const seconds = Number(value);
  if (![0, 30, 60, 300].includes(seconds)) return;
  usageState.interval = seconds;
  usageSavePrefs();
  usageSchedule();
}
function setUsageTab(tab) {
  if (!USAGE_TABS.includes(tab) || usageState.tab === tab) return;
  usageState.tab = tab;
  if ($('usage-detail-panel')) $('usage-detail-panel').scrollTop = 0;
  usageSyncChrome();
  if (usageState.data) {
    usageRenderDetail(usageState.data);
    usageRenderPagination(usageState.data);
  }
}
function usagePage(delta) {
  if (!usageState.data) return;
  const direction = Number(delta) < 0 ? -1 : 1;
  if (usageState.tab === 'requests') {
    const records = (usageState.data.dashboard && usageState.data.dashboard.records) || {};
    const total = usageNum(records.total) || 0;
    const pages = Math.max(1, Math.ceil(total / usageState.limit));
    const current = Math.floor(usageState.offset / usageState.limit);
    const next = Math.min(pages - 1, Math.max(0, current + direction));
    if (next === current) return;
    usageState.offset = next * usageState.limit;
    loadUsage();
    return;
  }
  const list = usageState.tab === 'providers' ? usageChannelRows(usageState.data) : usageState.data.by_model;
  const pages = Math.max(1, Math.ceil((Array.isArray(list) ? list.length : 0) / usageState.limit));
  const next = Math.min(pages - 1, Math.max(0, usageState.pageAgg + direction));
  if (next === usageState.pageAgg) return;
  usageState.pageAgg = next;
  usageRenderDetail(usageState.data);
  usageRenderPagination(usageState.data);
}
function toggleUsageSource() {
  usageState.sourceOpen = !usageState.sourceOpen;
  usageApplySourceOpen();
  usageSavePrefs();
}
// 面板默认收起(首屏留给指标卡与热力图),展开是用户选择,下次打开沿用。
function usageApplySourceOpen() {
  const panel = $('usage-source');
  const button = $('usage-source-toggle');
  if (panel) panel.hidden = !usageState.sourceOpen;
  if (button) button.setAttribute('aria-expanded', String(usageState.sourceOpen));
}

// ---- 渲染 -----------------------------------------------------------------
function usageRender(data) {
  usageRenderCards(data);
  usageRenderFilters(data);
  const analytics = $('usage-analytics');
  if (!analytics || analytics.open) {
    usageRenderHeat(data);
    usageRenderTrend(data);
  }
  usageRenderDetail(data);
  usageRenderPagination(data);
  usageRenderSource(data);
}

function usageRenderCards(data) {
  const totals = (data && data.totals) || {};
  const scope = (data && data.scope) || {};
  const set = (id, text, title) => {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    if (title !== undefined && el.setAttribute) el.setAttribute('title', title);
  };
  const reqs = usageNum(totals.reqs);
  set('usage-reqs', reqs === null ? '—' : fmtCount(reqs));
  const from = usageLocalDayKey(scope.from);
  const to = usageLocalDayKey(scope.to);
  set('usage-request-hint', from && to ? `${from} – ${to}` : '可用日志');
  const tokensTotal = usageNum(totals.tokens_total);
  set('usage-tokens', fmtTok(tokensTotal), tokensTotal === null ? ''
    : `${fmtCount(tokensTotal)} tokens = 新增输入 ${fmtCount(totals.tokens_in)} + 输出 ${fmtCount(totals.tokens_out)} + 缓存读取 ${fmtCount(totals.cache_read)}`);
  // 三段拆分各自是一个不折行的小块:窄卡片里整块换行,不会把「缓存 8.65B」从中间拆开。
  const split = $('usage-token-split');
  if (split) {
    split.innerHTML = [['新增', totals.tokens_in], ['输出', totals.tokens_out], ['缓存', totals.cache_read]]
      .map(([label, value]) => `<span class="usage-split"${usageTokTitle(value)}><span>${label}</span> ${fmtTok(value)}</span>`)
      .join('');
  }
  set('usage-cache', usageRatio(totals.cache_hit_rate));
  set('usage-cache-hint', `读取 ${fmtTok(totals.cache_read)} tokens`,
    `缓存命中率 = 缓存读取 / (新增输入 + 缓存读取);读取 ${fmtCount(totals.cache_read)} tokens`);
  const rate = usageNum(totals.ok_rate);
  set('usage-success', fmtPct(rate));
  const failed = usageNum(data && data.dashboard && data.dashboard.outcomes && data.dashboard.outcomes.failed);
  const unknown = usageNum(data?.dashboard?.outcomes?.unknown) || 0;
  const samples = usageNum(scope.status_samples) ?? reqs;
  set('usage-ok-rate', reqs === null ? '暂无成功率样本'
    : unknown ? `${fmtCount(samples)} 次结果样本 · ${fmtCount(unknown)} 次结果未知`
      : rate === null ? '暂无成功率样本' : `${fmtCount(samples)} 次结果样本`,
    '成功率按已记录最终结果的请求计算；断流与取消计为失败。Harness 模型结束结果独立于 HTTP 状态，结果未知的本地用量不参与计算');
  // 成功率低于 95% 时把数字本身染成告警色:失败是这页唯一需要人动手看的数字。
  const success = $('usage-success');
  if (success && success.classList) {
    success.classList.toggle('is-low', rate !== null && rate < 95);
    success.classList.toggle('is-bad', rate !== null && rate < 85);
  }
  // 失败条数单独标出来:成功率要心算,失败次数直接给。「0 次」时不出徽标,免得抢注意力。
  const failEl = $('usage-fail');
  if (failEl) {
    failEl.hidden = !failed;
    failEl.textContent = failed ? `失败 ${fmtCount(failed)} 次` : '';
    if (failed && failEl.setAttribute) {
      failEl.setAttribute('title', `区间内失败的请求 ${fmtCount(failed)} 次;可以按「仅失败」筛选明细`);
    }
  }
  // 速度/首响应是补充指标,放在「更多指标」里;格式与诊断页同一套(app.js 的 fmtRate / fmtTtfb),
  // 没有样本时也是「—」而不是 0。卡片只有聚合后的 tok/s,按「1 秒输出 tps 个」交给 fmtRate。
  set('usage-speed', fmtRate({ speed_tps: totals.speed_tps }), '含等待吞吐 TPS = 有耗时样本的输出 Tokens 合计 / 模型或请求阶段总秒数，不是逐 Token 生成速度');
  set('usage-tpm', usageTpmText(totals.speed_tpm), '等效吞吐 TPM = 未舍入的吞吐 TPS × 60，不是滚动一分钟用量');
  set('usage-decode-speed', fmtRate({ speed_tps: totals.decode_tps }), '生成 TPS 仅使用完整逐 Token 时间样本；汇总输出 / 汇总生成秒数，缓冲完整块不参与');
  set('usage-first-event', usageDuration(totals.first_event_p50_ms), '模型阶段开始到首个已记录流事件(P50)，可能是 block-start；不是 HTTP 响应头或首 Token');
  const providerTiming = data.scope?.timing === 'provider';
  set('usage-ttft-label', providerTiming ? '后台首字 P50' : '首内容 P50');
  set('usage-ttft', usageDuration(totals.ttft_p50_ms), providerTiming
    ? '供应商后台 first_token_ms 的 P50，仅已同步并唯一匹配的请求'
    : '按记录的客户端、网关或模型阶段起点，到首个已记录内容增量的 P50；仅已测样本，不代表服务端开始生成');
  const ttfb = $('usage-ttfb');
  if (ttfb) {
    ttfb.textContent = fmtTtfb(usageNum(totals.ttfb_p50_ms));
    // 日志里的 ttfb_ms 量的是「上游响应头到达」,不是模型首个输出 token:标签不能用「首字」冒充。
    if (ttfb.setAttribute) {
      ttfb.setAttribute('title', '上游响应头到达时间(P50),不是模型首个输出 token 的时间');
      ttfb.setAttribute('aria-label', '首响应 P50:上游响应头到达时间,不是模型首个输出 token 的时间');
    }
    usageRelabelTtfb(ttfb);
  }
}
// 静态 HTML 里的标签文字写成「首字延迟」会误导;这里就地改成「首响应」,找不到标签就只靠
// title/aria 兜底。不改 index.html(那是外壳的文件)。
function usageRelabelTtfb(value) {
  const parent = value && value.parentNode;
  const children = parent && parent.children ? parent.children : null;
  if (!children) return;
  for (const child of children) {
    if (child === value || !child || child.id) continue;
    if (child.tagName && String(child.tagName).toLowerCase() !== 'span') continue;
    if (child.textContent && child.textContent.indexOf('首字') !== -1) child.textContent = '首响应 P50';
  }
}

// 下拉选项只用 facets(服务端在 provider/model 过滤**之前**算好的清单),这样选中一个
// 供应商之后其余供应商仍在列表里。当前值即使不在清单里也保留并标成「当前筛选」,
// 绝静默重置 —— 否则页面显示「全部」而请求还带着旧筛选。
function usageFacetOptions(items, allLabel, current) {
  const list = (Array.isArray(items) ? items : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      value: String(item.value ?? item.label ?? ''),
      label: String(item.label ?? item.value ?? ''),
    }))
    .filter(item => item.value !== '' || item.label !== '');
  const values = new Set(list.map(item => item.value));
  const html = [`<option value="">${esc(allLabel)}</option>`]
    .concat(list.map(item => `<option value="${esc(item.value)}">${esc(item.label)}</option>`));
  if (current && !values.has(current)) {
    html.push(`<option value="${esc(current)}">${esc(current)}(当前筛选,无匹配)</option>`);
  }
  return html.join('');
}
function usageFillSelect(id, items, current, allLabel) {
  const el = $(id);
  if (!el) return;
  const html = usageFacetOptions(items, allLabel, current);
  if (el._mixrOptions !== html) {
    if (document.activeElement === el) {
      el._mixrPending = html; // 下拉正开着:失焦后再换
    } else {
      el.innerHTML = html;
      el._mixrOptions = html;
      el._mixrPending = null;
    }
  }
  if (!el._mixrPending && document.activeElement !== el) el.value = current || '';
}
function usageRenderFilters(data) {
  const dashboard = (data && data.dashboard) || {};
  const facets = dashboard.facets || {};
  // 供应商下拉:值是渠道键,文字与供应商页签同一套撞名规则(下拉里放不下小标,写成「名字 · 协议组」)。
  const channels = (Array.isArray(facets.channels) ? facets.channels : []).map(usageFacetChannel);
  const label = usageChannelNamer(channels);
  const providerOptions = channels.map(row => {
    const shown = label(row);
    return { value: row.channel, label: shown.tag ? `${shown.name} · ${shown.tag}` : shown.name };
  });
  const modelFacets = Array.isArray(facets.models) && facets.models.length
    ? facets.models
    : (Array.isArray(data.by_model) ? data.by_model.map(m => ({ value: m.model || '', label: m.model || '' })) : []);
  usageFillSelect('usage-provider', providerOptions, usageState.provider, '全部供应商');
  usageFillSelect('usage-model', modelFacets, usageState.model, '全部模型');
  usageFillSelect('usage-status-code', facets.status_codes, usageState.statusCode, '全部状态码');
}

// ---- 区间趋势:只用本次响应的 series -----------------------------------------
function usageTrendRows(data) {
  const hourly = data && data.scope && data.scope.bucket === 'hour';
  const rows = new Map();
  for (const bucket of Array.isArray(data && data.series) ? data.series : []) {
    const t = String(bucket && bucket.t || '');
    if (!usageParseDayKey(t)) continue;
    const key = hourly ? t : t.slice(0, 10);
    const row = rows.get(key) || { t: key, reqs: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, tokens: 0 };
    row.reqs += usageNum(bucket.reqs) || 0;
    row.tokens_in += usageNum(bucket.tokens_in) || 0;
    row.tokens_out += usageNum(bucket.tokens_out) || 0;
    row.cache_read += usageNum(bucket.cache_read) || 0;
    row.tokens = row.tokens_in + row.tokens_out + row.cache_read;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => a.t.localeCompare(b.t));
}
function usageEnsureTrend() {
  if (usageState.trendRefs) return usageState.trendRefs;
  const holder = $('usage-chart-holder');
  const chart = holder && holder.parentNode;
  if (!chart || !document.createElement) return null;
  const root = document.createElement('section');
  root.id = 'usage-trend';
  root.className = 'usage-trend';
  root.setAttribute('aria-labelledby', 'usage-trend-title');
  const title = document.createElement('h3');
  title.id = 'usage-trend-title';
  const plot = document.createElement('div');
  plot.className = 'usage-trend-plot';
  const tip = document.createElement('div');
  tip.id = 'usage-trend-tooltip';
  tip.className = 'usage-trend-tooltip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  const live = document.createElement('p');
  live.className = 'sr-only';
  live.setAttribute('aria-live', 'polite');
  const details = document.createElement('details');
  details.className = 'usage-trend-table';
  const summary = document.createElement('summary');
  const wrap = document.createElement('div');
  wrap.className = 'table-wrap';
  const table = document.createElement('table');
  const head = document.createElement('thead');
  head.innerHTML = '<tr>' + ['时间', '请求', '新增输入', '输出', '缓存读取', '合计 tokens'].map(text => `<th scope="col">${text}</th>`).join('') + '</tr>';
  const body = document.createElement('tbody');
  body.id = 'usage-trend-rows';
  table.appendChild(head);
  table.appendChild(body);
  wrap.appendChild(table);
  details.appendChild(summary);
  details.appendChild(wrap);
  root.appendChild(title);
  root.appendChild(plot);
  root.appendChild(tip);
  root.appendChild(live);
  root.appendChild(details);
  chart.appendChild(root);
  usageState.trendRefs = { root, title, plot, tip, live, details, summary, body };
  plot.addEventListener('pointerover', event => {
    const mark = event.target.closest && event.target.closest('[data-trend-index]');
    if (mark) usageShowTrend(Number(mark.getAttribute('data-trend-index')), mark);
  });
  plot.addEventListener('click', event => {
    const mark = event.target.closest && event.target.closest('[data-trend-index]');
    if (mark) usageShowTrend(Number(mark.getAttribute('data-trend-index')), mark);
  });
  plot.addEventListener('pointerleave', () => {
    if (!plot.contains || !plot.contains(document.activeElement)) tip.hidden = true;
  });
  plot.addEventListener('focusin', event => {
    const mark = event.target.closest && event.target.closest('[data-trend-index]');
    if (mark) usageShowTrend(Number(mark.getAttribute('data-trend-index')), mark, true);
  });
  plot.addEventListener('focusout', event => {
    if (!event.relatedTarget || !plot.contains || !plot.contains(event.relatedTarget)) tip.hidden = true;
  });
  plot.addEventListener('keydown', usageTrendKey);
  return usageState.trendRefs;
}
function usageTrendTime(t, full = false) {
  const parts = usageParseDayKey(t);
  if (!parts) return '—';
  const hour = /T(\d{2}):/.exec(t);
  return `${full || parts.y !== new Date().getFullYear() ? parts.y + '-' : ''}${usagePad(parts.m)}-${usagePad(parts.d)}${hour ? ' ' + hour[1] + ':00' : ''}`;
}
function usageRenderTrend(data) {
  const refs = usageEnsureTrend();
  if (!refs) return;
  const rows = usageTrendRows(data);
  const hourly = data && data.scope && data.scope.bucket === 'hour';
  const metric = usageState.metric;
  const width = Math.max(Number(refs.plot.clientWidth) || 480, rows.length * 8 + 60);
  const signature = [hourly, metric, width, ...rows.map(row => `${row.t}:${row.reqs}:${row.tokens_in}:${row.tokens_out}:${row.cache_read}`)].join('|');
  if (refs.signature === signature) return; // 同版轮询保留焦点与当前读数,不重建SVG
  refs.signature = signature;
  const focused = refs.plot.contains && refs.plot.contains(document.activeElement);
  const focusDate = focused && usageState.trendRows[usageState.trendIndex] ? usageState.trendRows[usageState.trendIndex].t : '';
  usageState.trendRows = rows;
  const found = focusDate ? rows.findIndex(row => row.t === focusDate) : -1;
  usageState.trendIndex = found >= 0 ? found : Math.min(usageState.trendIndex, Math.max(0, rows.length - 1));
  refs.title.textContent = `${USAGE_METRIC_LABELS[metric]} 趋势`;
  refs.summary.textContent = `${hourly ? '按小时' : '按日'}查看趋势数据(${fmtCount(rows.length)} ${hourly ? '小时' : '天'})`;
  refs.details.hidden = !rows.length;
  refs.tip.hidden = true;
  refs.body.innerHTML = rows.map(row => `<tr><td>${usageTrendTime(row.t, true)}</td><td>${fmtCount(row.reqs)}</td>`
    + [row.tokens_in, row.tokens_out, row.cache_read, row.tokens].map(value => `<td${usageTokTitle(value)}>${fmtTok(value)}</td>`).join('') + '</tr>').join('');
  if (!rows.length) {
    refs.plot.innerHTML = '<p class="hint">本次查询没有返回趋势数据。</p>';
    return;
  }
  // 单一零基线,柱宽封顶 24px。空桶仍可聚焦,不把零值画成有高度的柱。
  const left = 44, right = width - 12, top = 18, bottom = 160;
  const values = rows.map(row => metric === 'reqs' ? row.reqs : row.tokens);
  const max = Math.max(...values, 0);
  const step = 10 ** Math.floor(Math.log10(max || 1));
  const unit = max / step;
  const ceiling = Math.max(1, (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * step);
  const slot = (right - left) / rows.length;
  const barWidth = Math.max(2, Math.min(24, slot - 2));
  const format = value => metric === 'reqs' ? (value >= 1000 ? fmtTok(value) : fmtCount(value)) : fmtTok(value);
  const grid = [0, ceiling / 2, ceiling].filter((value, index, all) => metric !== 'reqs' || Number.isInteger(value) || index === all.length - 1)
    .map(value => {
      const y = bottom - value / ceiling * (bottom - top);
      return `<line x1="${left}" y1="${y}" x2="${right}" y2="${y}"/><text x="${left - 8}" y="${y + 4}" text-anchor="end">${format(value)}</text>`;
    }).join('');
  const marks = rows.map((row, index) => {
    const value = values[index];
    const x = left + index * slot + (slot - barWidth) / 2;
    const y = bottom - value / ceiling * (bottom - top);
    const radius = Math.min(4, barWidth / 2, (bottom - y) / 2);
    const path = value ? `<path class="usage-trend-bar" d="M${x},${bottom}V${y + radius}Q${x},${y} ${x + radius},${y}H${x + barWidth - radius}Q${x + barWidth},${y} ${x + barWidth},${y + radius}V${bottom}Z"/>` : '';
    return `<g data-trend-index="${index}" role="img" tabindex="${index === usageState.trendIndex ? '0' : '-1'}" aria-label="${usageTrendTime(row.t, true)},${fmtCount(value)} ${metric === 'reqs' ? '次请求' : 'tokens'}">`
      + `<rect class="usage-trend-hit" x="${left + index * slot}" y="${top}" width="${slot}" height="${bottom - top}"/>${path}</g>`;
  }).join('');
  // 只在首/中/尾标时间,不让每根柱子都挤一个标签。跨天时标签保留日期。
  const tickIndexes = hourly && width < 420 ? [0, rows.length - 1] : [0, Math.floor((rows.length - 1) / 2), rows.length - 1];
  const ticks = [...new Set(tickIndexes)].map(index => {
    const x = left + (index + .5) * slot;
    const label = hourly && rows.every(row => row.t.slice(0, 10) === rows[0].t.slice(0, 10))
      ? usageTrendTime(rows[index].t).split(' ').pop() : usageTrendTime(rows[index].t);
    return `<text x="${x}" y="184" text-anchor="${index === 0 ? 'start' : index === rows.length - 1 ? 'end' : 'middle'}">${label}</text>`;
  }).join('');
  refs.plot.innerHTML = `<svg viewBox="0 0 ${width} 198" style="min-width:${width}px" role="group" aria-label="${hourly ? '按小时' : '按日'}${USAGE_METRIC_LABELS[metric]}柱状趋势,零基线;方向键查看,Esc 收起读数">`
    + `<g class="usage-trend-axis">${grid}${ticks}</g>${marks}</svg>`;
  if (focused) {
    const element = refs.plot.querySelector(`[data-trend-index="${usageState.trendIndex}"]`);
    if (element && element.focus) element.focus();
    usageShowTrend(usageState.trendIndex, element, true);
  }
}
function usageShowTrend(index, element, announce = false) {
  const refs = usageState.trendRefs;
  const row = usageState.trendRows[index];
  if (!refs || !row) return;
  usageState.trendIndex = index;
  const value = usageState.metric === 'reqs' ? row.reqs : row.tokens;
  const text = `${fmtCount(value)} ${usageState.metric === 'reqs' ? '次请求' : 'tokens'}\n${usageTrendTime(row.t, true)}`;
  refs.tip.textContent = text;
  refs.tip.hidden = false;
  if (element && element.getBoundingClientRect && refs.root.getBoundingClientRect) {
    const box = refs.root.getBoundingClientRect();
    const mark = element.getBoundingClientRect();
    const tipWidth = Math.min(refs.tip.offsetWidth || 180, box.width - 16);
    refs.tip.style.left = Math.round(Math.min(Math.max(8, mark.left - box.left + mark.width / 2 - tipWidth / 2), Math.max(8, box.width - tipWidth - 8))) + 'px';
    refs.tip.style.top = '28px';
  }
  if (announce) refs.live.textContent = text;
}
function usageTrendKey(event) {
  const refs = usageState.trendRefs;
  if (!refs || !['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(event.key)) return;
  event.preventDefault();
  if (event.key === 'Escape') { refs.tip.hidden = true; return; }
  const last = usageState.trendRows.length - 1;
  const index = event.key === 'Home' ? 0 : event.key === 'End' ? last
    : Math.max(0, Math.min(last, usageState.trendIndex + (event.key === 'ArrowLeft' ? -1 : 1)));
  const marks = refs.plot.querySelectorAll('[data-trend-index]');
  marks.forEach(mark => mark.setAttribute('tabindex', Number(mark.getAttribute('data-trend-index')) === index ? '0' : '-1'));
  const element = refs.plot.querySelector(`[data-trend-index="${index}"]`);
  if (element && element.focus) element.focus();
  usageShowTrend(index, element, true);
}

// ---- 卡片 → 热力图 ---------------------------------------------------------
// daily:后端给的按日汇总(本地日期)。旧后端没有 dashboard 时,从 series 按天求和 ——
// 同一批行、同一种口径,只是粒度粗一点,不会造出不存在的历史。
function usageDailyRows(data) {
  const dashboard = data && data.dashboard;
  const list = dashboard && Array.isArray(dashboard.daily) ? dashboard.daily : null;
  if (list) {
    return list
      .filter(row => row && usageParseDayKey(row.t))
      .map(row => {
        const tokensIn = usageNum(row.tokens_in) || 0;
        const tokensOut = usageNum(row.tokens_out) || 0;
        const cacheRead = usageNum(row.cache_read) || 0;
        return {
          t: String(row.t).slice(0, 10),
          reqs: usageNum(row.reqs) || 0,
          tokens_in: tokensIn, tokens_out: tokensOut, cache_read: cacheRead,
          tokens: tokensIn + tokensOut + cacheRead,
        };
      });
  }
  const series = Array.isArray(data && data.series) ? data.series : [];
  const map = new Map();
  for (const bucket of series) {
    if (!bucket) continue;
    const key = String(bucket.t || '').slice(0, 10);
    if (!usageParseDayKey(key)) continue;
    const row = map.get(key) || { t: key, reqs: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, tokens: 0 };
    row.reqs += usageNum(bucket.reqs) || 0;
    row.tokens_in += usageNum(bucket.tokens_in) || 0;
    row.tokens_out += usageNum(bucket.tokens_out) || 0;
    row.cache_read += usageNum(bucket.cache_read) || 0;
    row.tokens = row.tokens_in + row.tokens_out + row.cache_read;
    map.set(key, row);
  }
  return [...map.values()].sort((a, b) => a.t.localeCompare(b.t));
}

// 色阶阈值:取区间内正值的 25/50/75 分位。单个超大日不会把所有其他日子压成同一级。
function usageHeatThresholds(values) {
  const positive = values.filter(value => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
  if (!positive.length) return [0, 0, 0];
  const at = q => positive[Math.min(positive.length - 1, Math.max(0, Math.ceil(q * positive.length) - 1))];
  let t1 = at(0.25);
  let t2 = at(0.5);
  let t3 = at(0.75);
  if (!(t1 > 0)) t1 = positive[0];
  if (!(t2 > t1)) t2 = t1;
  if (!(t3 > t2)) t3 = t2;
  return [t1, t2, t3];
}
function usageHeatLevel(value, thresholds) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n <= thresholds[0]) return 1;
  if (n <= thresholds[1]) return 2;
  if (n <= thresholds[2]) return 3;
  return 4;
}

// 一次算清实际覆盖周(每块最多53周)的日期、数值、状态与色阶。纯计算,不改 DOM。
function usageHeatModel(data) {
  const scope = (data && data.scope) || {};
  const dashboard = (data && data.dashboard) || {};
  const hasDashboard = !!(data && data.dashboard && typeof data.dashboard === 'object');
  const now = new Date();
  const todayKey = usageDayKey(now);
  const todayDate = usageDayDate(todayKey);
  const rangeStartKey = usageLocalDayKey(scope.from) || todayKey;
  const rangeEndKey = usageLocalDayKey(scope.to) || todayKey;
  const anchor = usageDayDate(rangeEndKey) || todayDate;
  const weekStart = usageAddDays(anchor, -usageMondayIndex(anchor));

  const daily = usageDailyRows(data);
  const map = new Map(daily.map(row => [row.t, row]));
  const coverage = dashboard.coverage || {};
  // first_ts / last_ts 只是「日志里实际出现过的记录」的观察边界,不是保留期承诺:
  //   · first_ts 之前:可能被轮转/清理掉了,属于未知 → 标成「未覆盖」,绝不当作 0;
  //   · last_ts 之后到今天:每次读取都已扫到当前时刻,这段时间没有记录就是**确实没有请求**
  //     → 仍然算在覆盖范围内,画成真实的 0,不能因为「最后一条记录是三天前」就说未覆盖。
  // 没有 dashboard 的旧响应用统计区间本身当覆盖范围(series 就是这段时间的全部桶)。
  const covFirstKey = usageLocalDayKey(coverage.first_ts) || (hasDashboard ? null : rangeStartKey);
  const covLastKey = covFirstKey
    ? (todayKey > covFirstKey ? todayKey : usageLocalDayKey(coverage.last_ts) || todayKey)
    : (hasDashboard ? null : rangeEndKey);

  // 从第一周有日志处开始,不为填满容器补空白周。长历史每次最多展开一块,最后一块只画实际剩余周。
  const expanded = Math.max(0, usageState.heatExpanded | 0);
  const dataStartKey = covFirstKey || rangeStartKey;
  const dataStart = usageDayDate(dataStartKey) || anchor;
  const dataStartWeek = usageAddDays(dataStart, -usageMondayIndex(dataStart));
  const weeksNeeded = Math.max(1, Math.round((weekStart - dataStartWeek) / (7 * 86400000)) + 1);
  const weeks = Math.min(weeksNeeded, USAGE_WEEK_COUNT * (expanded + 1));
  const gridStart = usageAddDays(weekStart, -(weeks - 1) * 7);
  const gridEnd = usageAddDays(weekStart, 6);
  const gridStartKey = usageDayKey(gridStart);
  const gridEndKey = usageDayKey(gridEnd);
  const cells = [];
  const byKey = new Map();
  for (let index = 0; index < weeks * 7; index += 1) {
    const date = usageAddDays(gridStart, index);
    const key = usageDayKey(date);
    const row = map.get(key);
    const tokensIn = row ? row.tokens_in : 0;
    const tokensOut = row ? row.tokens_out : 0;
    const cacheRead = row ? row.cache_read : 0;
    const covered = !!(covFirstKey && covLastKey && key >= covFirstKey && key <= covLastKey);
    const future = date.getTime() > todayDate.getTime();
    const cell = {
      key, date,
      reqs: row ? row.reqs : 0,
      tokens_in: tokensIn, tokens_out: tokensOut, cache_read: cacheRead,
      tokens: tokensIn + tokensOut + cacheRead,
      // 区间 / 覆盖 / 未来各自独立:它们与「区间内的 0」不是一回事。
      active: key >= rangeStartKey && key <= rangeEndKey,
      covered,
      future,
      level: 0,
    };
    cells.push(cell);
    byKey.set(key, cell);
  }

  const metricValue = cell => (usageState.metric === 'reqs' ? cell.reqs : cell.tokens);
  const thresholds = usageHeatThresholds(cells.filter(cell => cell.active && cell.covered).map(metricValue));
  for (const cell of cells) {
    if (!cell.active || !cell.covered) { cell.level = 0; continue; }
    // 「这一天有没有活动」看请求数或任一 token 计数,而不是只看当前指标:某些行没有
    // 遥测(in/out/cache 全缺),按 Tokens 着色时合计是 0,但那一天确实发生过请求,
    // 不能画成和「没有请求」一样的空白色阶。
    const active = cell.reqs > 0 || cell.tokens > 0;
    cell.level = active ? Math.max(1, usageHeatLevel(metricValue(cell), thresholds)) : 0;
  }

  // 月份标签:从每列第一天取月份,变化处换标签并计算跨列宽度。
  const months = [];
  for (let week = 0; week < weeks; week += 1) {
    const date = usageAddDays(gridStart, week * 7);
    const month = date.getMonth() + 1;
    const year = date.getFullYear();
    const last = months[months.length - 1];
    if (!last || last.month !== month || last.year !== year) months.push({ year, month, start: week, span: 1 });
    else last.span += 1;
  }

  const activeCells = cells.filter(cell => cell.active);
  const activeDays = activeCells.filter(cell => cell.covered).length;
  const daysWithReqs = activeCells.filter(cell => cell.covered && (cell.reqs > 0 || cell.tokens > 0)).length;
  const anyOutside = cells.some(cell => !cell.covered && !cell.future);
  // 「不在区间」只算有日志覆盖的日子:没有日志的日子格子与浮层都读作「未覆盖」,不另起一种状态。
  const anyInactive = cells.some(cell => !cell.active && !cell.future && cell.covered);
  const anyFuture = cells.some(cell => cell.future);
  const latestActive = [...cells].reverse().find(cell => cell.active && cell.covered)
    || [...cells].reverse().find(cell => cell.active)
    || cells[cells.length - 1];
  const total = data && data.totals ? usageNum(data.totals.reqs) : null;
  const hasRequests = daysWithReqs > 0 || (total !== null && total > 0);

  return {
    weeks, gridStart, gridEnd, gridStartKey, gridEndKey, rangeStartKey, rangeEndKey,
    todayKey, cells, byKey, months, thresholds, activeDays, daysWithReqs, hasRequests,
    hasCoverage: !!covFirstKey, coverageStartKey: covFirstKey,
    anyOutside, anyInactive, anyFuture,
    // 往前翻的入口:统计区间本身伸到当前块之前(例如「全部」而数据比画出来的更早)。
    hasEarlier: weeks < weeksNeeded, earlierWeeks: Math.min(USAGE_WEEK_COUNT, weeksNeeded - weeks),
    tabKey: latestActive ? latestActive.key : gridStartKey,
  };
}

function usageDayLabel(key) {
  const parts = usageParseDayKey(key);
  if (!parts) return String(key || '—');
  const date = usageDayDate(key);
  return `${parts.m}月${parts.d}日 周${USAGE_WEEKDAY_CHARS[date.getDay()]}`;
}

// 四种状态必须说清楚:未来 / 未覆盖 / 不在区间 / 区间内的真实 0。
function usageHeatCellText(cell) {
  const base = usageDayLabel(cell.key);
  if (cell.future) return `${base} · 未来日期,尚无数据`;
  if (!cell.covered) return `${base} · 未覆盖:数据源没有这一天的日志`;
  if (!cell.active) return `${base} · 不在当前统计区间`;
  return `${base} · ${fmtCount(cell.reqs)} 次请求 · ${fmtTok(cell.tokens)} tokens`;
}
function usageHeatCellLabel(cell) {
  const base = usageDayLabel(cell.key);
  if (cell.future) return `${base},未来日期`;
  if (!cell.covered) return `${base},未覆盖`;
  if (!cell.active) return `${base},不在当前统计区间`;
  return `${base},${fmtCount(cell.reqs)} 次请求,${fmtTok(cell.tokens)} tokens`;
}

function usageHeatSignature(model) {
  return [usageState.metric, model.weeks, model.gridStartKey, model.rangeStartKey, model.rangeEndKey,
    model.anyOutside ? 1 : 0, model.anyInactive ? 1 : 0,
    model.cells.map(cell => `${cell.key}:${cell.reqs}:${cell.tokens_in}:${cell.tokens_out}:${cell.cache_read}:${cell.active ? 1 : 0}${cell.covered ? 1 : 0}${cell.future ? 1 : 0}`).join(';')]
    .join('|');
}

// 图例有两种宿主:外壳(index.html)已经在 .usage-chart-foot 里放了色阶图例,此时只在
// 它后面补「不在区间 / 未来」两个色块(只在当前窗口真有这类格子时出现),绝不重复渲染第二份;
// 旧版页面没有图例时才自建。每种状态的含义写在色块的 title 里,不在图例行里铺句子。
function usageLegendHost() {
  if (usageState.legendResolved) return usageState.legendHost;
  usageState.legendResolved = true;
  usageState.legendHost = document.querySelector ? document.querySelector('.heatmap-legend') : null;
  const host = usageState.legendHost;
  if (host && host.querySelectorAll) {
    Array.from(host.querySelectorAll('[data-level]')).forEach(swatch => {
      const level = swatch.getAttribute('data-level');
      if (level === '0') {
        swatch.setAttribute('title', '0:区间内确实没有请求');
        swatch.setAttribute('aria-label', '0 次请求');
      } else {
        swatch.setAttribute('title', `用量第 ${level} 级(越深越高)`);
        swatch.setAttribute('aria-label', `用量第 ${level} 级`);
      }
    });
    const outside = host.querySelector ? host.querySelector('.heatmap-legend-outside') : null;
    if (outside && outside.setAttribute) outside.setAttribute('title', '未覆盖:数据源没有这一天的日志,不是 0');
  }
  return host;
}
function usageLegendExtra(host) {
  if (usageState.legendExtra) return usageState.legendExtra;
  if (!host || !host.appendChild || !document.createElement) return null;
  const extra = document.createElement('span');
  extra.className = 'heatmap-legend-extra';
  extra.id = 'usage-heatmap-legend-extra';
  host.appendChild(extra);
  usageState.legendExtra = extra;
  return extra;
}
// 0 与未覆盖已在外壳的色阶里各有色块;这里只补当前窗口里真实出现的另外两种状态。
function usageLegendNotes(model) {
  const notes = [];
  if (model.anyInactive) notes.push({ attr: 'data-active="false"', label: '不在区间', title: '不在当前统计区间:不参与统计,也不是 0' });
  if (model.anyFuture) notes.push({ attr: 'data-future="true"', label: '未来', title: '未来日期,尚无数据' });
  return notes;
}
const usageLegendSwatch = note => `<span class="heatmap-legend-swatch" ${note.attr} title="${esc(note.title)}" aria-hidden="true"></span>`
  + `<span class="heatmap-legend-label" title="${esc(note.title)}">${esc(note.label)}</span>`;
// 自建图例(旧版页面无 .heatmap-legend 时):色阶 + 三种非零状态都有色块。
function usageHeatLegend(model) {
  const parts = [
    '<span class="heatmap-legend-swatch" data-level="0" title="0:区间内确实没有请求" aria-hidden="true"></span><span class="heatmap-legend-label">0 请求</span>',
    '<span class="heatmap-legend-label">少</span>'
    + [1, 2, 3, 4].map(level => `<span class="heatmap-legend-swatch" data-level="${level}" aria-hidden="true"></span>`).join('')
    + '<span class="heatmap-legend-label">多</span>',
  ];
  if (model.anyOutside) parts.push(usageLegendSwatch({ attr: 'data-coverage="outside"', label: '未覆盖', title: '未覆盖:数据源没有这一天的日志,不是 0' }));
  parts.push(...usageLegendNotes(model).map(usageLegendSwatch));
  return `<div class="heatmap-legend">${parts.join('')}</div>`;
}

// 容器尺寸只用于格子密度,不决定周数。量不到宽度时沿用上一次尺寸。
function usageHeatAvail() {
  const holder = $('usage-chart-holder');
  const width = holder ? Number(holder.clientWidth) || 0 : 0;
  return Math.max(0, width - 6 - USAGE_HEAT_LABEL_W); // 6 = 焦点环留的左右各 3px 内边距
}
function usageMeasureHeat() {
  const avail = usageHeatAvail();
  // 视图隐藏时量到 0:沿用上一次的列数,不为看不见的页面重画。
  if (!avail) return false;
  const changed = avail !== usageState.heatFit;
  usageState.heatFit = avail;
  return changed;
}
// 这么多周时每格大约多宽(只用来决定星期标签写几个字;真实尺寸由样式表的 minmax 给)。
function usageHeatCellSize(weeks) {
  const avail = usageHeatAvail();
  if (!avail) return weeks <= 26 ? USAGE_HEAT_CELL_MAX : USAGE_HEAT_CELL_MIN;
  const size = (avail + USAGE_HEAT_GAP) / weeks - USAGE_HEAT_GAP;
  return Math.max(USAGE_HEAT_CELL_MIN, Math.min(USAGE_HEAT_CELL_MAX, size));
}
// 卡片宽度变了(窗口缩放、侧栏收起、视图从隐藏变可见)才重画;同宽的回调直接跳过。
function usageHeatResize() {
  if (!usageState.data) return;
  if (usageMeasureHeat()) usageRenderHeat(usageState.data);
  usageRenderTrend(usageState.data);
}

function usageRenderHeat(data) {
  usageMeasureHeat();
  const model = usageHeatModel(data);
  usageState.heatModel = model;
  const chart = $('usage-chart-holder') && $('usage-chart-holder').parentNode;
  if (chart && chart.setAttribute) chart.setAttribute('data-split', model.weeks <= 13 ? 'true' : 'false');
  usageRenderHeatSummary(model);

  const empty = $('usage-chart-empty');
  if (empty) {
    const none = !model.hasRequests;
    empty.hidden = !none;
    empty.textContent = none
      ? (!model.hasCoverage
        ? '数据源暂无可用的请求日志。'
        : (model.activeDays === 0 ? '这个统计区间里没有可用的日志记录。' : '这个区间里没有请求。'))
      : '';
  }

  const root = $('usage-heatmap');
  // 格子小于 USAGE_HEAT_SPARSE_CELL 时是满版密排(星期只标一半、圆角收小);样式表只认这一个开关。
  const sparse = usageHeatCellSize(model.weeks) >= USAGE_HEAT_SPARSE_CELL;
  const sig = (sparse ? 'c|' : 'd|') + usageHeatSignature(model);
  if (root && root.setAttribute) {
    // 外壳给的 role="img" 会把所有格子从无障碍树里抹掉;这里换成容器语义。
    root.setAttribute('role', 'group');
    root.setAttribute('data-weeks', String(model.weeks));
    root.setAttribute('data-density', sparse ? 'compact' : 'dense');
    root.setAttribute('style', `--usage-cell:${usageHeatCellSize(model.weeks)}px`);
  }
  if (!root || sig === usageState.heatSig) return;
  usageState.heatSig = sig;
  if (usageState.heatDate && !model.byKey.has(usageState.heatDate)) usageState.heatDate = null;
  usageRenderDailyTable(model);

  const tabKey = usageState.heatDate || model.tabKey;
  // 月份标签:列数太少的月(窗口首尾常有 1 周残月)不写文字,只占位 —— 否则
  // 「10月」会直接压到右边「11月」上。整月的 4–5 列永远够宽。
  const months = model.months.map((month, index) => {
    const label = month.month === 1 || (index === 0 && month.year !== new Date().getFullYear())
      ? `${month.year}/${month.month}` : `${month.month}月`;
    return `<span class="heatmap-month" title="${month.year}年${month.month}月" style="grid-column:${month.start + 1} / span ${month.span}">${month.span >= 3 ? label : ''}</span>`;
  }).join('');
  // 七行固定周一到周日。格子够大时写全七个字;密排时行很窄,只标一/三/五/日。
  const weekdays = [0, 1, 2, 3, 4, 5, 6]
    .map(row => `<span>${sparse || row % 2 === 0 ? USAGE_WEEKDAY_CHARS[(row + 1) % 7] : ''}</span>`).join('');
  const cells = model.cells.map(cell => {
    // 区间外的日期淡化显示:它既不是 0,也不该和真实 0 抢同一块底色。
    const ghosts = !cell.active && !cell.future;
    const attrs = [
      'class="heatmap-cell"',
      ghosts ? 'style="opacity:0.35"' : '',
      'role="img"',
      `data-date="${cell.key}"`,
      `data-level="${cell.level}"`,
      `data-active="${cell.active}"`,
      `data-coverage="${cell.covered ? 'inside' : 'outside'}"`,
      ghosts ? 'data-inactive="true"' : '',
      cell.future ? 'data-future="true"' : '',
      `tabindex="${cell.key === tabKey ? '0' : '-1'}"`,
      `aria-label="${esc(usageHeatCellLabel(cell))}"`,
    ].filter(Boolean).join(' ');
    return `<div ${attrs}></div>`;
  }).join('');
  const gridLabel = `按日用量热力图,${model.weeks} 周,周一为第一行;方向键逐日查看,点击或聚焦查看数值`;
  if (root.setAttribute) root.setAttribute('aria-label', gridLabel);
  // 月份与日格共用实测格子宽度;不足一屏的日历靠左,不拉大列间距。
  // 外层两列网格让星期标签与日历共用同一套行高,月份行与格子共用同一套列宽。
  const layout = '<div class="heatmap-layout" style="display:grid;grid-template-columns:auto minmax(0,1fr);column-gap:8px;row-gap:4px">'
    + '<span aria-hidden="true"></span>'
    + `<div class="heatmap-months" aria-hidden="true">${months}</div>`
    + `<div class="heatmap-weekdays" aria-hidden="true">${weekdays}</div>`
    + `<div class="heatmap-grid">${cells}</div>`
    + '</div>';

  // 图例:外壳已有就用它的色阶,只补当前窗口出现的状态色块;否则在热力图里自建一份。
  const host = usageLegendHost();
  let legend = '';
  if (host) {
    const extra = usageLegendExtra(host);
    if (extra) {
      const notes = usageLegendNotes(model);
      extra.innerHTML = notes.map(usageLegendSwatch).join('');
      extra.hidden = !notes.length;
    }
  } else {
    legend = usageHeatLegend(model);
  }
  root.innerHTML = layout + legend;

  // 窄屏日历在自己的滚动区里横向滚动,重画后锚到最近一周(右边),而不是半年以前的旧数据。
  const holder = $('usage-chart-holder');
  if (holder && holder.scrollWidth > holder.clientWidth + 4) {
    holder.scrollLeft = holder.scrollWidth;
  }
  // 键盘读数时重画会把焦点冲掉:把焦点还给同一个日期。
  if (usageState.heatFocus && usageState.heatDate && root.querySelector) {
    const element = root.querySelector(`[data-date="${usageState.heatDate}"]`);
    if (element && element.focus) element.focus();
  }
  if (usageState.heatDate) usageShowHeatDate(usageState.heatDate);
}

// 标题下一行只说「这块日历画的是哪段时间」:指标与区间已由旁边的切换钮和上方筛选栏表达,
// 总量已在指标卡里,不再在这里复述。摘要行只在窗口里出现「未覆盖」时补一句最早日志的日期。
function usageRenderHeatSummary(model) {
  const label = $('usage-range-label');
  if (label) {
    // 窗口是「最近 N 周」,不是固定 53 周:默认按数据覆盖裁剪,展开后才变长。
    const windowLabel = usageState.heatExpanded > 0 ? `已展开 ${model.weeks} 周` : `最近 ${model.weeks} 周`;
    const start = model.coverageStartKey && model.coverageStartKey > model.gridStartKey ? model.coverageStartKey : model.gridStartKey;
    const end = model.rangeEndKey < model.todayKey ? model.rangeEndKey : model.todayKey;
    label.textContent = `${windowLabel} · ${start} – ${end}`;
    if (label.setAttribute) label.setAttribute('title', `${model.gridStartKey} – ${model.gridEndKey},每列一周,周一在上`);
  }
  const summary = $('usage-calendar-summary');
  if (summary) {
    const note = model.anyOutside && model.coverageStartKey
      ? `最早一条日志 ${model.coverageStartKey},之前的日期未覆盖。` : '';
    summary.textContent = note;
    summary.hidden = !note;
  }
  usageRenderHeatSide(model);
  const expand = $('usage-calendar-expand');
  if (expand) {
    const capped = usageState.heatExpanded >= USAGE_MAX_EXPAND;
    expand.hidden = !model.hasEarlier;
    expand.disabled = !model.hasEarlier || capped;
    if (model.hasEarlier && capped) expand.textContent = '已展开到上限';
    else if (model.hasEarlier) expand.textContent = `查看更早的 ${model.earlierWeeks} 周`;
  }
}

// 日历右侧的窗口概览:全部从已经画出来的格子里算,不发新的查询。
function usageRenderHeatSide(model) {
  const set = (id, text) => { const el = $(id); if (el) el.textContent = text; };
  const active = model.cells.filter(cell => cell.active && cell.covered);
  const withReqs = active.filter(cell => cell.reqs > 0);
  const metric = usageState.metric === 'reqs' ? 'reqs' : 'tokens';
  const value = cell => (metric === 'reqs' ? cell.reqs : cell.tokens);
  const format = n => (metric === 'reqs' ? fmtCount(n) + ' 次' : fmtTok(n));
  const total = withReqs.reduce((sum, cell) => sum + value(cell), 0);
  const peak = withReqs.reduce((best, cell) => (!best || value(cell) > value(best) ? cell : best), null);
  set('usage-side-active', active.length ? `${withReqs.length} / ${active.length} 天` : '—');
  set('usage-side-daily-label', metric === 'reqs' ? '日均请求' : '日均 Tokens');
  set('usage-side-daily', withReqs.length ? format(Math.round(total / withReqs.length)) : '—');
  const dailyEl = $('usage-side-daily');
  // 「日均」只除以有请求的天:没请求的日子不拉低均值。完整数字一并放进 title。
  if (dailyEl) dailyEl.title = withReqs.length ? `有请求的 ${withReqs.length} 天平均;合计 ${fmtCount(total)}${metric === 'reqs' ? ' 次' : ' tokens'}` : '';
  const peakEl = $('usage-side-peak');
  if (peakEl) {
    peakEl.textContent = peak ? format(Math.round(value(peak))) : '—';
    // 峰值是哪一天要能一眼看到,但不要把日期塞进大数字里。
    peakEl.title = peak ? `${peak.key} 单日最高:${fmtCount(value(peak))}${metric === 'reqs' ? ' 次' : ' tokens'}` : '';
  }
}

// 更早的 53 周块:只在统计区间确实伸到当前块之前时才出现。
function expandUsageCalendar() {
  if (!usageState.data) return;
  const model = usageState.heatModel || usageHeatModel(usageState.data);
  if (!model.hasEarlier || usageState.heatExpanded >= USAGE_MAX_EXPAND) return;
  usageState.heatExpanded += 1;
  usageRenderHeat(usageState.data);
}

// ---- 热力图的表格等价物(按日) -------------------------------------------
function usageFindChild(node, tag) {
  const children = node && node.children ? node.children : [];
  for (const child of children) if (child && String(child.tagName || '').toLowerCase() === tag) return child;
  return null;
}
function usageEnsureDailyTable() {
  if (usageState.dailyRefs) return usageState.dailyRefs;
  let body = $('usage-daily-rows');
  let details = $('usage-daily-details');
  let summary = null;
  if (!body) {
    const holder = $('usage-chart-holder');
    const host = (holder && holder.parentNode) || holder;
    if (!host || !document.createElement) return null;
    details = document.createElement('details');
    details.className = 'usage-trend-table';
    details.id = 'usage-daily-details';
    summary = document.createElement('summary');
    summary.textContent = '按日查看数据';
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    const table = document.createElement('table');
    const head = document.createElement('thead');
    head.innerHTML = `<tr>${['日期', '请求', '新增输入', '输出', '缓存读取', '合计 tokens'].map(text => `<th scope="col">${text}</th>`).join('')}</tr>`;
    body = document.createElement('tbody');
    body.id = 'usage-daily-rows';
    table.appendChild(head);
    table.appendChild(body);
    wrap.appendChild(table);
    details.appendChild(summary);
    details.appendChild(wrap);
    host.appendChild(details);
  }
  if (!summary && details) summary = usageFindChild(details, 'summary');
  usageState.dailyRefs = { details, summary, body };
  return usageState.dailyRefs;
}
function usageRenderDailyTable(model) {
  const refs = usageEnsureDailyTable();
  if (!refs || !refs.body) return;
  const days = model.cells.filter(cell => cell.active && cell.covered);
  if (refs.details) refs.details.hidden = days.length === 0;
  if (refs.summary) refs.summary.textContent = `按日查看数据(共 ${days.length} 天)`;
  const tok = value => `<td${usageTokTitle(value)}>${fmtTok(value)}</td>`;
  refs.body.innerHTML = days.map(cell => `<tr><td>${cell.key}</td><td>${fmtCount(cell.reqs)}</td>`
    + tok(cell.tokens_in) + tok(cell.tokens_out) + tok(cell.cache_read) + tok(cell.tokens) + '</tr>').join('');
}

// ---- 浮层与键盘读数 -------------------------------------------------------
function usageTipElement() {
  let tip = $('usage-chart-tooltip');
  if (tip) return tip;
  const holder = $('usage-chart-holder');
  if (!holder) return null;
  tip = holder.querySelector ? holder.querySelector('.chart-tip') : null;
  if (!tip && holder.appendChild && document.createElement) {
    tip = document.createElement('div');
    tip.className = 'chart-tip';
    tip.id = 'usage-chart-tooltip';
    tip.hidden = true;
    holder.appendChild(tip);
  }
  return tip;
}
function usageHideTip() {
  const tip = usageTipElement();
  if (tip) tip.hidden = true;
}
// 播报区放在 holder 里,而不是会被 innerHTML 重建的 #usage-heatmap 里。
function usageEnsureHeatLive() {
  if (usageState.heatLive) return usageState.heatLive;
  let live = $('usage-heatmap-live');
  if (!live) {
    const holder = $('usage-chart-holder');
    if (!holder || !document.createElement || !holder.appendChild) return null;
    live = document.createElement('p');
    live.className = 'sr-only';
    live.id = 'usage-heatmap-live';
    live.setAttribute('aria-live', 'polite');
    holder.appendChild(live);
  }
  usageState.heatLive = live;
  return live;
}
function usagePositionTip(tip, element) {
  const holder = $('usage-chart-holder');
  if (!tip || !holder || !element || typeof element.getBoundingClientRect !== 'function') return;
  if (typeof holder.getBoundingClientRect !== 'function') return;
  const holderBox = holder.getBoundingClientRect();
  const cellBox = element.getBoundingClientRect();
  // 浮层按滚动区的内容坐标定位:窄屏日历横向滚动后要补上 scrollLeft,否则浮层会偏出可视区。
  const scrollX = Number(holder.scrollLeft) || 0;
  const scrollY = Number(holder.scrollTop) || 0;
  const width = Math.min(tip.offsetWidth || 200, Math.max(0, holderBox.width - 16));
  const height = tip.offsetHeight || 48;
  const center = cellBox.left - holderBox.left + cellBox.width / 2;
  const left = Math.min(Math.max(8, center - width / 2), Math.max(8, holderBox.width - width - 8));
  // 默认在格子上方;上方放不下(前两行)就翻到格子下方,不盖住正在看的那一格。
  const above = cellBox.top - holderBox.top - height - 6;
  const below = cellBox.top - holderBox.top + (cellBox.height || 0) + 6;
  tip.style.left = Math.round(left + scrollX) + 'px';
  tip.style.top = Math.round((above >= 4 ? above : below) + scrollY) + 'px';
}
function usageShowHeatDate(key, options = {}) {
  const model = usageState.heatModel;
  if (!model || !key || !model.byKey.has(key)) return null;
  const cell = model.byKey.get(key);
  usageState.heatDate = key;
  const tip = usageTipElement();
  if (tip) {
    tip.hidden = false;
    // 浮层分两行:日期 / 读数(样式表用 pre-line 换行)。日志内容只当文字,不进 innerHTML。
    tip.textContent = usageHeatCellText(cell).replace(' · ', '\n');
    const root = $('usage-heatmap');
    const element = options.element || (root && root.querySelector ? root.querySelector(`[data-date="${key}"]`) : null);
    if (element) usagePositionTip(tip, element);
  }
  if (options.announce) {
    const live = usageEnsureHeatLive();
    if (live) live.textContent = usageHeatCellText(cell);
  }
  return cell;
}
// 漫游 tabindex:同一时刻只有一格是 Tab 停靠点,方向键在格间移动。
function usageHeatRoving(key) {
  const root = $('usage-heatmap');
  if (!root || !root.querySelectorAll) return;
  const cells = root.querySelectorAll('.heatmap-cell');
  if (!cells) return;
  Array.from(cells).forEach(element => {
    if (element && element.getAttribute && element.setAttribute) {
      element.setAttribute('tabindex', element.getAttribute('data-date') === key ? '0' : '-1');
    }
  });
}
function usageHeatCellOf(event) {
  let node = event && event.target;
  for (let guard = 0; node && guard < 8; guard += 1) {
    if (node.dataset && node.dataset.date) return node;
    node = node.parentNode;
  }
  return null;
}
function usageHeatPointer(event) {
  const cell = usageHeatCellOf(event);
  if (!cell) return;
  usageState.heatKeyMode = false;
  usageShowHeatDate(cell.dataset.date, { element: cell });
}
function usageHeatLeave() {
  // 方向键正在读时,鼠标移出去不该把读数关掉;指针自己打开的浮层则跟着指针收起。
  if (usageState.heatFocus && usageState.heatKeyMode) return;
  usageState.heatDate = null;
  usageHideTip();
}
function usageHeatFocusIn(event) {
  usageState.heatFocus = true;
  const cell = usageHeatCellOf(event);
  if (cell) usageShowHeatDate(cell.dataset.date, { element: cell });
}
function usageHeatFocusOut(event) {
  // 焦点在日历内部从一格移到另一格时也会冒泡出 focusout;那不是"离开热力图"。
  const root = $('usage-heatmap');
  const next = event && event.relatedTarget;
  if (next && root && typeof root.contains === 'function' && root.contains(next)) {
    usageState.heatFocus = true;
    return;
  }
  usageState.heatFocus = false;
  usageState.heatKeyMode = false;
  usageState.heatDate = null;
  usageHideTip();
}
// 左右 = 前后一周,上下 = 前后一天,Home/End = 块首尾,Esc 收起。
function usageHeatKey(event) {
  const model = usageState.heatModel;
  if (!model || !event) return;
  const key = event.key;
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Escape'].includes(key)) return;
  if (event.preventDefault) event.preventDefault();
  usageState.heatFocus = true;
  usageState.heatKeyMode = true;
  if (key === 'Escape') {
    usageState.heatDate = null;
    usageHideTip();
    return;
  }
  const fromKey = usageState.heatDate || model.tabKey || model.gridStartKey;
  const fromDate = usageDayDate(fromKey) || model.gridEnd;
  let next;
  if (key === 'Home') next = model.cells[0].key;
  else if (key === 'End') next = model.cells[model.cells.length - 1].key;
  else {
    const delta = key === 'ArrowLeft' ? -7 : key === 'ArrowRight' ? 7 : key === 'ArrowUp' ? -1 : 1;
    next = usageDayKey(usageAddDays(fromDate, delta));
  }
  if (!model.byKey.has(next)) next = fromKey; // 到边界就停住,不越界
  const root = $('usage-heatmap');
  const element = root && root.querySelector ? root.querySelector(`[data-date="${next}"]`) : null;
  usageShowHeatDate(next, { announce: true, element });
  usageHeatRoving(next);
  if (element && element.focus) element.focus();
}

// ---- 明细表:请求 / 供应商 / 模型 ------------------------------------------
// err_class 是受控枚举,标签与诊断页「失败分类」筛选同一套叫法;不认识的值退回「失败」。
const USAGE_ERR_LABELS = {
  stream_aborted: '断流', cancelled: '客户端取消', econnreset: '连接被重置', upstream_server: '上游故障',
  upstream_request: '上游拒绝', budget_exhausted: '额度耗尽', rate_limit: '限流', authentication: '认证失败',
  network_error: '网络错误',
};
// 状态列给人话:成功 / 失败分类;HTTP 状态码作为次级等宽小字跟在后面,原始错误与分类码放 title。
// err / err_class 优先于数字上的 200(断流时 status 仍记 200)。
function usageRecordStatus(row) {
  const status = usageNum(row.status);
  const outcome = usageDshOutcome(row);
  if (outcome) {
    const label = usageResultLabel(row);
    const details = [row.finish_reason, row.err_class, row.err].filter(Boolean).join(' · ');
    const title = `Harness 模型结果；${status === null ? 'HTTP 状态未记录' : `HTTP ${status}`}${details ? ' · ' + details.slice(0, 300) : ''}`;
    return `<span class="badge ${outcome === 'completed' ? 'ok' : outcome === 'failed' ? 'err' : 'muted'} badge-dot" title="${esc(title)}">${label}</span>`;
  }
  if (status === null && ['codex-local', 'claude-local', 'dsh-local'].includes(row.source))
    return '<span class="muted" title="客户端已记录用量；HTTP 状态、请求耗时与首响应未记录">用量已记录</span>';
  const errClass = typeof row.err_class === 'string' ? row.err_class : '';
  const err = row.err ? String(row.err) : '';
  if (!err && !errClass && status !== null && status >= 200 && status < 400) return '<span class="badge ok badge-dot">成功</span>';
  if (err || errClass || (status !== null && (status === 0 || status >= 400))) {
    const label = USAGE_ERR_LABELS[errClass] || '失败';
    const raw = [errClass, err.slice(0, 300)].filter(Boolean).join(' · ');
    const title = `${status ? `HTTP ${status}` : '没有拿到上游响应'}${raw ? ' · ' + raw : ''}`;
    const code = status ? `<span class="usage-st-code">${status}</span>` : '';
    return `<span class="usage-st" title="${esc(title)}"><span class="badge err badge-dot">${esc(label)}</span>${code}</span>`;
  }
  return '—';
}
function usageRecordRow(row) {
  const modelOut = typeof row.model_out === 'string' ? row.model_out : '';
  const modelIn = typeof row.model_in === 'string' ? row.model_in : '';
  const primary = modelOut || modelIn;
  // model_out 是实际生效的模型;别名只在两者不同时以次要样式附在后面。
  const modelCell = primary
    ? esc(primary) + (modelOut && modelIn && modelOut !== modelIn
      ? ` <span class="muted model-alias" title="日志里的原始模型名 ${esc(modelIn)}">别名 ${esc(modelIn)}</span>` : '')
    : '—';
  // 每项单独显示:缺失是「—」,记录为 0 就是 0,不从其它字段推断是否回报。
  const when = fmtFullTime(row.ts);
  const source = row.source === 'codex-local' ? 'Codex 本地' : row.source === 'claude-local' ? 'Claude 本地'
    : row.source === 'dsh-local' ? 'DeepSeek Harness 本地' : '';
  const providerTiming = row.timing_source === 'provider';
  const timingScope = providerTiming ? '后台' : USAGE_TIMING_SCOPES[row.source] || '网关';
  const totalTitle = providerTiming
    ? row.provider_timing_id === null ? '尚未同步到这次请求的后台计时'
      : `供应商后台总耗时${row.provider_timing_precision_ms === 1000 ? '，后台精度为整秒' : ''}；本地总耗时 ${usageDuration(row.local_ms)}`
    : row.source === 'dsh-local'
    ? '总响应时间：Harness 模型阶段开始到本次响应结算，包含阶段内准备、等待、重试和输出，不含之前的预处理或之后的工具执行；不是 HTTP 耗时'
    : timingScope === '客户端'
      ? '客户端总耗时：客户端发起 HTTP 请求到收到响应完成事件，包含连接、上传、等待和接收；按客户端原生遥测计时，不等于供应商后台耗时'
      : '网关总耗时：MixRouter 收到请求到响应结束，包含准备、等待、重试和输出；失败或取消时截止到请求结束';
  const firstTitle = (providerTiming
    ? row.provider_timing_id === null ? '尚未同步到这次请求的后台计时'
      : `${row.ttft_ms == null ? '供应商后台未提供首字耗时' : '供应商后台首字耗时'}；本地首内容 ${usageDuration(row.local_ttft_ms)}`
    : row.timing_quality === 'buffered' ? USAGE_BUFFERED_TIMING
    : timingScope === '客户端'
      ? '客户端首内容：客户端发起 HTTP 请求到收到首个文本、推理文本或工具参数增量；不代表服务端开始生成，也不等于供应商后台首字'
      : row.source === 'dsh-local'
        ? '阶段首内容：Harness 模型阶段开始到首个非空文本、推理或工具增量；仅完整流时间样本'
        : '网关首内容：MixRouter 收到请求到记录首个内容增量；不代表服务端开始生成')
    + (usageNum(row.ttfb_ms) === null ? '' : `；HTTP 首响应 ${usageDuration(row.ttfb_ms)}，与首内容分开计时`);
  const latency = '<div class="usage-latency">' + [
    ['ttft_ms', providerTiming ? '后台首字' : timingScope + '首内容', usageTokenDelay(row), firstTitle],
    ['ms', timingScope + '总耗时', usageNum(row.ms), totalTitle],
  ].map(([key, label, value, title]) => {
    const missing = value === null || value < 0;
    return `<div class="usage-latency-line" title="${esc(title)}"><span>${label}</span>`
      + `<span class="usage-latency-value" data-timing="${key}"${missing ? ' data-missing="true"' : ''}>${missing ? '—' : (value / 1000).toFixed(2) + 's'}</span></div>`;
  }).join('') + '</div>';
  const cells = [
    [fmtWhen(row.ts), when],
    [`<span class="usage-app-label" data-app="${esc(row.app || '')}">${esc(USAGE_APP_LABELS[row.app] || row.app || '—')}</span>`],
    [esc(row.provider || '—') + (source ? ` <span class="muted">${source}</span>` : '')
      + (row.timing_quality === 'buffered' ? ` <span class="muted" title="${esc(USAGE_BUFFERED_TIMING)}">流时间不完整</span>` : ''), row.provider],
    [modelCell, [primary, modelIn && modelIn !== primary ? `原始模型 ${modelIn}` : '', row.request_id ? `请求 ID ${row.request_id}` : ''].filter(Boolean).join(' · ')],
    ...[row.in, row.out, row.cache_read].map(value => [fmtTok(usageNum(value)), usageNum(value) === null ? '' : fmtCount(value)]),
    [usageRecordStatus(row)],
    [latency],
    [fmtRate(row), `含等待吞吐 TPS = 输出 Tokens / ${timingScope}总秒数；等效输出 TPM ${usageTpmText(usageThroughputTpm(row))} = 未舍入 TPS × 60，不是服务商配额 TPM`],
    [usageDuration(row.first_event_ms), '模型阶段开始到首个已记录流事件，可能是 block-start；不是 HTTP 响应头或首 Token'],
    [fmtTtfb(usageNum(row.ttfb_ms)), 'HTTP 上游响应头到达时间;不是首流事件或首 Token，Harness 本地未记录时保持空缺'],
    [fmtRate({ speed_tps: usageDecodeTps(row) }), row.timing_quality === 'buffered' ? USAGE_BUFFERED_TIMING : '生成 TPS = 输出 Tokens / 首 Token 到模型结算的秒数；仅完整逐 Token 时间样本'],
    [usageTpmText(usageThroughputTpm(row)), '等效输出吞吐 TPM = 未舍入吞吐 TPS × 60；不是滚动一分钟用量或服务商配额 TPM'],
  ];
  return '<tr>' + cells.map(([content, title], index) => `<td data-column="${USAGE_REQUEST_KEYS[index]}"${title ? ` title="${esc(title)}"` : ''}>${content}</td>`).join('') + '</tr>';
}
// 供应商按渠道分组(后端 dashboard.by_channel):新日志带渠道 id 与渠道所在的协议组;
// 旧日志只有显示名,后端按同协议组同名并进唯一的渠道,并不进去的单独一行、provider_id 为空。
// 名字不撞(不分大小写)只写名字;撞名补协议组小标;同一协议组里还撞,再补渠道 id(旧日志写「旧日志」)。
// 旧后端(没有 by_channel)退回按显示名合计的 by_provider:没有协议组信息,不补小标。
const usageChannelRows = data => {
  const list = data && data.dashboard && data.dashboard.by_channel;
  if (Array.isArray(list)) return list;
  return (Array.isArray(data && data.by_provider) ? data.by_provider : []).map(p => ({
    ...p, channel: p.name === '(未知)' ? 'none' : p.name, provider_id: '', app: '', name: p.name,
  }));
};
// facets.channels 是 {value,label,app,provider_id},转成与 by_channel 同样的形状再交给 usageChannelNamer。
const usageFacetChannel = item => ({
  channel: String(item.value), name: String(item.label), app: item.app || '', provider_id: item.provider_id || '',
});
function usageChannelNamer(rows) {
  const names = new Map(), groups = new Map();
  for (const row of rows) {
    if (row.channel === 'none') continue;
    const name = String(row.name).toLowerCase();
    names.set(name, (names.get(name) || 0) + 1);
    groups.set(`${row.app}\n${name}`, (groups.get(`${row.app}\n${name}`) || 0) + 1);
  }
  return row => {
    if (row.channel === 'none') {
      return { name: '未记录渠道', tag: '', title: '请求失败于选渠道之前,或日志缺 provider 字段', unknown: true };
    }
    const name = String(row.name);
    const lower = name.toLowerCase();
    if ((names.get(lower) || 0) < 2 || !row.app) return { name, tag: '', title: '' };
    const group = USAGE_APP_LABELS[row.app] || row.app || '未知协议组';
    const id = row.provider_id;
    const title = id
      ? `${group} 协议组的渠道 · id ${id}`
      : `${group} 协议组 · 旧日志没有渠道 id,只记了显示名`;
    if ((groups.get(`${row.app}\n${lower}`) || 0) < 2) return { name, tag: group, title };
    return { name, tag: `${group} · ${id || '旧日志'}`, title };
  };
}
function usageChannelCell(shown) {
  if (shown.unknown) return `<span class="usage-prov-unknown" title="${esc(shown.title)}">${esc(shown.name)}</span>`;
  if (!shown.tag) return esc(shown.name);
  return `${esc(shown.name)}<span class="usage-prov-app" title="${esc(shown.title)}">${esc(shown.tag)}</span>`;
}
function usageAggregateRow(kind, row, label) {
  const cacheRead = usageNum(row.cache_read) || 0;
  const denom = (usageNum(row.tokens_in) || 0) + cacheRead;
  const hit = denom ? fmtPct(cacheRead * 100 / denom) : '—';
  const name = kind === 'providers' ? usageChannelCell(label(row)) : esc(row.model || '—');
  const value = kind === 'providers' ? row.channel : row.model;
  const link = value ? `<button class="usage-drilldown" type="button" onclick="usageDrillDown('${kind === 'providers' ? 'provider' : 'model'}', ${esc(JSON.stringify(value))})" title="筛选此${kind === 'providers' ? '供应商' : '模型'}的请求日志">${name}</button>` : name;
  const tok = value => `<td${usageTokTitle(value)}>${fmtTok(value)}</td>`;
  return `<tr><td>${link}</td><td>${fmtCount(row.reqs)}</td>`
    + tok(row.tokens_in) + tok(row.tokens_out) + tok(row.cache_read) + `<td>${hit}</td></tr>`;
}
function usageDetailSlice(data) {
  const tab = usageState.tab;
  const columns = USAGE_DETAIL_HEAD[tab] || USAGE_DETAIL_HEAD.requests;
  if (tab === 'requests') {
    const records = (data && data.dashboard && data.dashboard.records) || null;
    const rows = records && Array.isArray(records.rows) ? records.rows : [];
    return { tab, columns, rows, total: records ? (usageNum(records.total) || 0) : null, available: !!records };
  }
  const list = tab === 'providers' ? usageChannelRows(data) : data.by_model;
  const all = Array.isArray(list) ? list : [];
  const pages = Math.max(1, Math.ceil(all.length / usageState.limit));
  usageState.pageAgg = Math.min(usageState.pageAgg, pages - 1);
  const start = usageState.pageAgg * usageState.limit;
  return { tab, columns, rows: all.slice(start, start + usageState.limit), total: all.length, available: true };
}
function usageRenderDetail(data) {
  const head = $('usage-table-head');
  const body = $('usage-rows');
  const count = $('usage-count');
  const slice = usageDetailSlice(data);
  const records = data && data.dashboard && data.dashboard.records;
  const sort = records && records.sort || 'ts';
  const order = records && records.order || 'desc';
  const firstLabel = usageState.timing === 'provider' ? '后台首字' : '首内容';
  const focusedSort = document.activeElement && document.activeElement.getAttribute('data-usage-sort');
  const sortIcon = '<svg viewBox="0 0 12 14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4"><path class="usage-sort-up" d="m3 5 3-3 3 3"/><path class="usage-sort-down" d="m3 9 3 3 3-3"/></svg>';
  if (head) head.innerHTML = `<tr>${slice.columns.map((text, index) => {
    const key = slice.tab === 'requests' ? USAGE_REQUEST_KEYS[index] : '';
    if (key === 'latency') {
      const field = sort === 'ttft_ms' ? 'ttft_ms' : 'ms';
      const direction = field === sort ? (order === 'asc' ? 'ascending' : 'descending') : 'none';
      return `<th scope="col" data-column="latency" aria-sort="${direction}"><div class="usage-latency-heading">`
        + `<button class="usage-sort" data-usage-sort="${field}" type="button" onclick="setUsageSort('${field}')" title="按${field === 'ttft_ms' ? firstLabel : USAGE_SORT_LABELS[field]}排序">延迟${sortIcon}</button>`
        + '<select id="usage-latency-sort" data-usage-sort="latency" aria-label="延迟排序指标" title="延迟排序指标" onchange="setUsageSort(this.value)">'
        + [['ms', '总耗时'], ['ttft_ms', firstLabel]].map(([value, label]) => `<option value="${value}"${field === value ? ' selected' : ''}>${label}</option>`).join('')
        + '</select></div></th>';
    }
    const sortable = key && Object.hasOwn(USAGE_SORT_LABELS, key);
    const direction = key === sort ? (order === 'asc' ? 'ascending' : 'descending') : 'none';
    return `<th scope="col"${key ? ` data-column="${key}"` : ''}${sortable ? ` aria-sort="${direction}"` : ''}>`
      + (sortable ? `<button class="usage-sort" data-usage-sort="${key}" type="button" onclick="setUsageSort('${key}')" title="按${text}排序">${text}${sortIcon}</button>` : text) + '</th>';
  }).join('')}</tr>`;
  if (head && focusedSort) head.querySelector(`[data-usage-sort="${focusedSort}"]`)?.focus();
  for (const [id, value] of [
    ['usage-requests-count', records ? records.total : data && data.totals && data.totals.reqs],
    ['usage-providers-count', usageChannelRows(data).length],
    ['usage-models-count', Array.isArray(data && data.by_model) ? data.by_model.length : 0],
  ]) {
    const element = $(id);
    if (element) element.textContent = fmtCount(value);
  }
  const exportButton = $('usage-export');
  if (exportButton) exportButton.disabled = !slice.rows.length || $('usage-data-frame')?.dataset.stale === 'true';
  const windowHint = $('usage-records-hint');
  if (windowHint) windowHint.textContent = records && records.scope === 'history'
    ? '保留历史：使用上方日期、渠道与结果筛选。统计仍按全部匹配记录计算。'
    : '仅展示筛选内最新 1000 条；统计仍按全部匹配记录计算。更早记录请切换保留历史。';
  const unit = slice.tab === 'requests' ? '条请求' : slice.tab === 'providers' ? '个供应商' : '个模型';
  if (count) {
    const prefix = slice.tab === 'requests' && records?.scope === 'recent' ? '最近' : '共';
    count.textContent = slice.available
      ? `${prefix} ${fmtCount(slice.total)} ${unit} · ${slice.tab === 'requests' ? `按${sort === 'ttft_ms' ? firstLabel : USAGE_SORT_LABELS[sort] || '时间'}${order === 'asc' ? '升序' : '降序'}` : '按请求数降序'}`
      : '服务端没有返回明细数据。';
    count.title = slice.tab === 'requests' && usageNum(records?.matched_total) !== null
      ? `当前筛选共匹配 ${fmtCount(records.matched_total)} 条；请求明细${records.scope === 'recent' ? '展示最近 1000 条以内' : '展示全部保留历史'}。` : '';
  }
  if (!body) return;
  if (!slice.available) {
    body.innerHTML = `<tr><td colspan="${slice.columns.length}">当前服务端未返回请求明细(需要 dashboard 数据)。</td></tr>`;
    return;
  }
  if (!slice.rows.length) {
    body.innerHTML = `<tr><td class="usage-empty" colspan="${slice.columns.length}"><strong>没有匹配的请求</strong><span>当前筛选下没有记录。调整区间或筛选条件再试。</span><button class="small" type="button" onclick="clearUsageFilters()">清除筛选</button></td></tr>`;
    usageApplyTableSettings();
    return;
  }
  // 撞名按下拉同一份清单(facets.channels:区间/协议组/状态内的全部渠道)算,不按当前页:
  // 翻页、选中某个渠道之后,同一个渠道的写法与下拉里一致。
  const facets = data && data.dashboard && data.dashboard.facets;
  const label = slice.tab === 'providers'
    ? usageChannelNamer(facets && Array.isArray(facets.channels) ? facets.channels.map(usageFacetChannel) : slice.rows)
    : null;
  body.innerHTML = slice.rows.map(row => (slice.tab === 'requests'
    ? usageRecordRow(row)
    : usageAggregateRow(slice.tab, row, label))).join('');
  usageApplyTableSettings();
}
function usageRenderPagination(data) {
  const prev = $('usage-prev');
  const next = $('usage-next');
  const label = $('usage-page-label');
  const slice = usageDetailSlice(data);
  const total = slice.total === null ? 0 : slice.total;
  const pages = Math.max(1, Math.ceil(total / usageState.limit));
  let page;
  if (slice.tab === 'requests') {
    const offset = usageNum(data && data.dashboard && data.dashboard.records && data.dashboard.records.offset);
    page = Math.floor((offset === null ? usageState.offset : offset) / usageState.limit) + 1;
  } else {
    page = usageState.pageAgg + 1;
  }
  page = Math.min(Math.max(1, page), pages);
  // 总数已在表格上方的计数行里,分页只说第几页。
  if (label) label.textContent = `第 ${fmtCount(page)} / ${fmtCount(pages)} 页`;
  if (prev) prev.disabled = page <= 1;
  if (next) next.disabled = page >= pages;
}

// 数据来源说明:来源、当前可用日志范围、口径。first_ts/last_ts 是**观察到的**边界,
// 不是保留期承诺;范围外是未知,不能算成 0。这里要把这层区别写清楚。
function usageRenderSource(data) {
  const el = $('usage-source-detail');
  if (!el) return;
  const scope = (data && data.scope) || {};
  const coverage = (data && data.dashboard && data.dashboard.coverage) || {};
  const first = usageLocalDayKey(coverage.first_ts);
  const last = usageLocalDayKey(coverage.last_ts);
  const today = usageDayKey(new Date());
  const lines = [
    `数据来源:${usageSourceLabel(data)}。网关请求来自本机请求日志及内存窗口；Codex、Claude 和 DeepSeek Harness 本地会话补入未经过网关的实际用量，路由请求与重复消息去重。`,
    `统计区间:${usageLocalDayKey(scope.from) || '—'} – ${usageLocalDayKey(scope.to) || '—'}(${scope.timezone || '本地时区'})。`,
    first && last
      ? `当前可用日志:最早一条记录 ${first},最新一条 ${last}。这是日志里实际观察到的最早/最晚记录,既不是完整保留期,也不保证中间没有断档;每天读取都会扫到当前时刻,所以 ${last} 之后到今天(${today})没有记录的日子按「没有请求」计算,而 ${first} 之前的日期显示为「未覆盖」,不会算成 0。`
      : '当前可用日志:数据源里暂时没有任何请求日志;热力图所有日期显示为「未覆盖」,而不是零用量。',
    '协议组按请求协议归类，不冒充客户端识别。供应商按渠道分组，旧日志没有渠道 id 时按同名渠道归并，归不了的单独一行。模型为精确匹配。搜索匹配模型、供应商、渠道 ID、请求 ID 或会话，作用于全部统计；HTTP 状态码与最终结果可独立筛选，err / err_class 优先于状态码。',
    '请求明细默认在当前筛选内取最新 1000 条，再按表头排序分页；切换「保留历史」可查询更早记录。卡片、趋势、供应商与模型统计始终使用全部匹配记录，不受明细窗口限制。网关历史保留 30 天、最多 10 万条；客户端本地用量读取同期最多 10 万条，不修改原会话。',
    '失败次数按实际记录计数，不从四舍五入的成功率倒推。导出本页包含完整数值、请求 ID 与错误信息。',
    'Tokens 合计 = 新增输入 + 输出 + 缓存读取;缓存命中率 = 缓存读取 / (新增输入 + 缓存读取)。新增输入包含缓存写入，OpenAI 已包含在输入中的缓存读取只计算一次。页面不折算金额。',
    'Codex 原生遥测可补充直连请求的状态、客户端耗时和首响应。仅按会话、模型、完整用量与完成时间唯一对应；采集前的历史记录仍为未知，不计入成功率、失败次数或速度样本。供应商无法从历史记录确定时显示未知，不使用当前渠道倒推。',
    '计时口径随来源标注：客户端总耗时从客户端发起 HTTP 请求到收到完成事件；网关总耗时从 MixRouter 收到请求到响应结束；DeepSeek Harness 阶段总耗时从模型阶段开始到本次助手响应结算，包含阶段内准备，不含此前预处理和之后的工具执行。未记录耗时的历史请求保持空缺。',
    '中转站计时直接同步供应商后台的 duration_ms 与 first_token_ms，并按渠道、模型、完整用量和完成时间唯一匹配。未同步、未接入或有歧义的请求保持空缺；不使用本地计时替代。输出 TPS 同样按后台总耗时计算。',
    '本地计时保留客户端、网关与 Harness 的原始测量。客户端直连记录由 MixRouter 读取遥测，不代表经过 MixRouter 转发。它与供应商后台的起止点和首字事件定义可能不同，差额也不能全部归因于网络。',
    'DeepSeek Harness 本地会话仅补入已记录的统计用量，不改变原请求路由。成功、失败和取消按模型结束证据判断，独立于 HTTP 状态；没有 HTTP 响应头证据时不虚构状态码或首响应。',
    '首流事件是模型阶段到首个记录流事件的延迟，可能是 block-start；首内容是从对应计时起点到首个已记录文本、推理文本或工具参数增量，不代表服务端开始生成。两者与 HTTP 首响应分开计时。Harness 上游未提供完整逐 Token / 推理时间（含隐藏推理）时标记「流时间不完整」，首内容与生成 TPS 留空。',
    '输出 TPS = 有耗时样本的输出合计 / 对应计时口径的总秒数（含等待）；生成 TPS = 完整逐 Token 时间样本的输出合计 / 生成总秒数。等效输出吞吐 TPM = 未舍入的输出 TPS × 60，不是滚动一分钟用量或服务商配额 TPM。首内容与总耗时合并显示在延迟列，首流事件、HTTP 首响应、生成 TPS 与吞吐 TPM 可在显示设置中开启。',
    '首响应 = 上游响应头到达的时间(ttfb_ms),不是模型首个输出 token 的时间;两者不能互相替代。',
  ];
  if (scope.local_usage) {
    const local = scope.local_usage;
    lines.splice(1, 0, `当前筛选包含 Codex 本地 ${fmtCount(local.codex)} 次、Claude 本地 ${fmtCount(local.claude)} 次、DeepSeek Harness 本地 ${fmtCount(local.dsh ?? 0)} 次。`
      + (local.truncated ? '本地记录已达到条数上限。' : '')
      + (local.warnings?.length ? `部分来源未读取：${local.warnings.join('；')}。` : ''));
  }
  el.innerHTML = lines.map(line => `<p>${esc(line)}</p>`).join('');
}

// ---- 生命周期 -------------------------------------------------------------
document.addEventListener('visibilitychange', () => {
  // 从后台切回来立即刷新一次:轮询在隐藏期间是跳过的,回来时数字可能已经过时。
  if (document.visibilityState === 'visible' && usageState.visible && usageState.inited) loadUsage({ automatic: true });
});
document.addEventListener('DOMContentLoaded', () => {
  const menu = $('usage-column-menu');
  if (menu) {
    document.addEventListener('click', event => {
      if (menu.open && !menu.contains(event.target)) menu.open = false;
    });
    menu.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      menu.open = false;
      menu.querySelector('summary').focus();
    });
  }
  const root = $('usage-heatmap') || $('usage-chart-holder');
  if (!root || !root.addEventListener) return;
  // 指针 / 触摸 / 键盘三种输入共用同一套读数。
  root.addEventListener('pointerover', usageHeatPointer);
  root.addEventListener('pointerleave', usageHeatLeave);
  root.addEventListener('click', usageHeatPointer);
  root.addEventListener('keydown', usageHeatKey);
  root.addEventListener('focusin', usageHeatFocusIn);
  root.addEventListener('focusout', usageHeatFocusOut);
  // 日历按卡片宽度定列数:容器尺寸变化时重新量一次。
  const holder = $('usage-chart-holder');
  if (typeof ResizeObserver === 'function' && holder) new ResizeObserver(usageHeatResize).observe(holder);
  else if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('resize', usageHeatResize);
});
