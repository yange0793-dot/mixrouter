'use strict';
// 概览的日志聚合独立于 5 秒状态轮询；读失败保留上次的趋势与数字。
let overviewUsage = null, overviewUsageTask = null, overviewUsageAttempt = 0, overviewUsageSync = null, overviewUsageError = '', overviewUsageDay = '';

// ---------------- 概览(只读) ----------------
// 这一页刻意**不放任何可写控件**:规划要求"每项配置只有一个主要编辑入口",概览只负责
// 把"现在什么样"和"你要动手做什么"摆出来,每条事项给一个跳到对应页的按钮。
// 客户端与会话来自 /api/state；今日用量与两条小时趋势来自 /api/usage，概览可见时最多每分钟读取。
function overviewJump(view, text) {
  // 跳转按钮只调视图切换,绝不发写请求(它连 api() 都不碰)。
  return `<button class="small" data-jump="${esc(view)}" onclick="showView(${handlerArg(view)})">${esc(text)}</button>`;
}
// 失败分类的短标签:沿用诊断页那张表(logs.js 的 LOG_ERR_CLASS_LABEL),只补路由侧的本地
// 错误码 —— no_route_error 这类请求根本没发出去,不会出现在上游分类里,而它恰恰是
// "模型没登记 / 槽位没绑定"这种最常见失败的名字。没收录的枚举原样显示,不隐藏原始值。
const OVERVIEW_ERR_CLASS_LABEL = {
  no_route_error: '未登记模型', model_ambiguous_error: '模型指向不唯一', provider_disabled_error: '渠道已停用',
  provider_key_unavailable_error: 'Key 不可用', wire_api_mismatch_error: '协议不匹配',
  unsupported_compaction: '压缩落点不支持', bad_credential: '凭据含控制字符',
  secret_source: '密钥源不可用', protocol_error: '协议错误',
};
function overviewErrClassLabel(name) {
  if (!name) return '未分类失败';
  if (typeof LOG_ERR_CLASS_LABEL !== 'undefined' && Object.hasOwn(LOG_ERR_CLASS_LABEL, name)) return LOG_ERR_CLASS_LABEL[name];
  return OVERVIEW_ERR_CLASS_LABEL[name] || name;
}
// 「需处理事项」清单。每一条都必须对应一个用户真能动手的状态,且能跳到管它的那一页;
// 没有事项时明确写出来——留空白会让人以为还没加载出来。
// 一条 = 一句人话标题 + 一行次级明细(渠道名 / 槽位;内部 id 用 mono 小字跟在后面)。
// 会让请求失败的排前面并标成 err,主动停用的只是提醒(warn)。
function overviewTodo() {
  const items = [];
  const ps = allProviders();
  const disabledProviders = ps.filter(p => p.enabled === false);
  const disabledKeys = ps.flatMap(p => (p.keys || []).filter(k => k.enabled === false).map(k => ({ provider: p, key: k })));
  // 槽位里的僵尸引用:槽位指向已删除的渠道。命中即失败,用户得在界面上看得见、能跳去改。
  const ghosts = ghostSlotRefs();
  // 明细的每一段:label 是人话,id 是原始值(可选)。纯文本进 title,HTML 版把 id 画成 mono 小字。
  const detail = parts => ({
    text: parts.map(p => p.id && p.id !== p.label ? `${p.label}（${p.id}）` : p.label).join('、'),
    html: parts.map(p => esc(p.label) + (p.id && p.id !== p.label ? ` <span class="mono">${esc(p.id)}</span>` : '')).join('、'),
  });

  // 最近窗口的失败聚合(/api/state 的 recent_failures)。概览此前只看到"成功率掉了",
  // 看不到为什么掉;这里把总量、占比最高的几类失败和最常被撞的模型名摆到首屏。
  // 阈值 5:单次重试抖动不值得报警;没有这个字段(旧服务端)或没有失败时整条不出现。
  const failures = state.recent_failures;
  const failedCount = Number(failures?.failed);
  if (Number.isFinite(failedCount) && failedCount >= 5) {
    const total = Number(failures.total);
    const scope = Number.isFinite(total) ? total : 1000;
    const classes = Object.entries(failures.by_class || {})
      .filter(([, count]) => Number(count) > 0)
      .sort((a, b) => Number(b[1]) - Number(a[1]) || String(a[0]).localeCompare(String(b[0])))
      .slice(0, 3)
      .map(([name, count]) => ({ label: `${overviewErrClassLabel(name)} ${count}` }));
    // top 已按计数降序;第一行就是最常见的那一对(模型, 分类)。模型名走 mono 小字。
    const topRow = Array.isArray(failures.top) ? failures.top[0] : null;
    if (topRow && topRow.model_in) classes.push({ label: '最常见模型', id: String(topRow.model_in) });
    items.push({
      level: 'err',
      title: `最近 ${scope} 条请求里有 ${failedCount} 条失败`,
      detail: detail(classes),
      view: 'diagnostics', action: '去诊断',
    });
  }

  if (ghosts.length) items.push({ level: 'err', title: '槽位里有失效引用，请求会失败', detail: detail(ghosts.map(g => ({ label: `${g.app} · ${g.slot}`, id: g.provider }))), view: 'providers', action: '去渠道与 Key' });
  if (disabledProviders.length) items.push({ level: 'warn', title: `${disabledProviders.length} 个渠道已停用`, detail: detail(disabledProviders.map(p => ({ label: p.name }))), view: 'providers', action: '去渠道与 Key' });
  if (disabledKeys.length) items.push({ level: 'warn', title: `${disabledKeys.length} 把 Key 已停用`, detail: detail(disabledKeys.map(({ provider, key }) => ({ label: `${provider.name} · ${key.label || key.id}`, id: key.id }))), view: 'providers', action: '去渠道与 Key' });

  if (!items.length) return '<p class="ov-ok" id="overview-todo-empty">没有需要处理的事项。</p>';
  return `<ul class="ov-todo" id="overview-todo-list">${items.map(it => `<li data-level="${it.level}"><span class="ov-todo-level">${it.level === 'err' ? '请求异常' : '已停用'}</span><div class="ov-todo-text"><b>${esc(it.title)}</b>${it.detail ? `<span class="ov-todo-detail" title="${esc(it.detail.text)}">${it.detail.html}</span>` : ''}</div>${overviewJump(it.view, it.action)}</li>`).join('')}</ul>`;
}
// 槽位的僵尸引用:槽位表里指向已删除渠道的条目。只读复算,不改任何状态。
function ghostSlotRefs() {
  const out = [];
  for (const app of Object.keys(APPS)) {
    for (const s of state?.slots?.[app] || []) {
      if (s.provider && !providers(app).some(p => p.id === s.provider)) out.push({ app: APPS[app].label, slot: s.name, provider: s.provider });
    }
  }
  return out;
}
function renderOverviewPage() {
  // 只写变了的块:轮询每 5 秒重画一次,内容没变还整块替换会收起展开的端点清单、丢掉按钮焦点。
  const paint = (id, html) => { const el = $(id); if (el._html !== html) { el.innerHTML = html; el._html = html; } };
  const gateway = $('ov-gateway-state');
  if (gateway) {
    const gatewayText = online ? '本机服务在线' : '本机服务离线';
    if (gateway.textContent !== gatewayText) gateway.textContent = gatewayText;
  }
  const proxyPort = $('ov-proxy-port'), portText = String(state?.proxy_port ?? '—');
  if (proxyPort && proxyPort.textContent !== portText) proxyPort.textContent = portText;
  if (!state) {
    // 从没读到过状态(首次连接就失败):说清楚在等什么,不让「读取中」一直挂着。
    for (const id of ['overview-todo', 'overview-clients', 'overview-endpoints']) paint(id, '<p class="hint">还没有读到服务状态，连接恢复后自动显示。</p>');
    for (const id of ['ov-revision', 'ov-pid', 'ov-tokens', 'ov-cooldowns']) $(id).textContent = '—';
    renderOverviewUsage();
    return;
  }
  const stats = state.stats || {};
  $('ov-version').textContent = state.version ?? '—';
  // 源码修订只显示前 12 位,全长给 title:截短是为了不撑破卡片,能核对才是它存在的意义。
  // 用 setAttribute(而不是 .title=)是为了与假 DOM 一致——两者在真实浏览器里等价。
  const rev = state.code_revision || '';
  $('ov-revision').textContent = '修订 ' + (rev ? rev.slice(0, 12) : '—');
  $('ov-revision').setAttribute('title', rev);
  $('ov-uptime').textContent = fmtUp(state.uptime_s);
  $('ov-uptime').setAttribute('title', lastSync && state.uptime_s != null ? '启动于 ' + fmtFullTime(lastSync.getTime() - state.uptime_s * 1000) : '');
  // 端口、进程号是标识符,不加千分位;全称放 title。
  const port = p => (p == null ? '—' : ':' + p);
  $('ov-pid').textContent = `PID ${state.pid || '—'} · ${port(state.proxy_port)} / ${port(state.ui_port)}`;
  $('ov-pid').setAttribute('title', `进程 ${state.pid || '未提供'} · 代理端口 ${state.proxy_port ?? '—'} · 控制台端口 ${state.ui_port ?? '—'}`);
  const today = todayView(stats);
  $('ov-reqs').textContent = today.reqs; $('ov-reqs').setAttribute('title', today.reqsTitle);
  $('ov-reqs-scope').textContent = today.scope;
  $('ov-tokens').textContent = `新增输入 ${today.inTok} / 输出 ${today.outTok}`;
  $('ov-tokens').setAttribute('title', `新增输入 ${fmtCount(stats.inTok)} / 输出 ${fmtCount(stats.outTok)} tokens${today.tokNote}`);
  const stateTokens = finiteOrNull(stats.inTok) === null || finiteOrNull(stats.outTok) === null ? null : Number(stats.inTok) + Number(stats.outTok);
  $('ov-token-total').textContent = fmtTok(stateTokens);
  $('ov-token-total').setAttribute('title', `新增输入与输出 ${fmtCount(stateTokens)}；缓存读取等待日志聚合${today.tokNote}`);
  // 会话按协议组归组(不是按客户端):直接给两组各几个,原来这里是冷却功能删掉后留下的固定句子。
  const sessions = state.sessions;
  $('ov-sessions').textContent = fmtCount(sessions?.length);
  $('ov-sessions').setAttribute('title', `当前保留的会话活动记录。${state.session_ttl_min ? '空闲保留时间 ' + fmtCount(state.session_ttl_min) + ' 分钟。' : ''}`);
  const codexSessions = (sessions || []).filter(s => s.app === 'codex').length;
  $('ov-cooldowns').textContent = sessions ? `Anthropic ${sessions.length - codexSessions} · OpenAI ${codexSessions}` : '—';
  $('ov-cooldowns').setAttribute('title', `按协议组归组，不按客户端：${GROUPS.claude} / ${GROUPS.codex}`);

  const todo = overviewTodo();
  paint('overview-todo', (online ? '' : '<p class="ov-data-status stale">离线 · 最后快照</p>') + todo);
  const todoPanel = $('overview-todo-panel');
  if (todoPanel) todoPanel.dataset.state = todo.includes('overview-todo-list') ? 'active' : 'clear';

  // 接入方式按客户端磁盘配置判断，与渠道页共用 liveFacts。
  paint('overview-clients', Object.keys(APPS).map(app => {
    const f = liveFacts(app);
    const connected = f.inRouter || f.direct;
    const model = f.slot?.model || f.lv?.model || '未配置';
    const mode = f.inRouter ? '经 MixRouter' : f.mode;
    const wire = f.lv?.wire_api;
    const target = f.healthy && !connected ? '未配置' : f.configuredName;
    const modelTitle = f.slot ? `${f.slot.alias} 对应的模型` : '客户端默认模型';
    const routeState = !online ? 'stale' : f.lv?.error ? 'error' : !f.lv ? 'unknown' : connected ? 'configured' : 'missing';
    return `<article class="route-line" data-app="${app}" aria-label="${esc(APPS[app].label)} 接入路线">
      <div class="route-client"><span class="route-field-label">客户端</span><h3>${esc(APPS[app].label)}</h3><small class="mono">${esc(APPS[app].cfg)}</small><span class="route-status" data-state="${routeState}">${esc(f.stateLabel)}</span></div>
      <div class="route-path" data-connected="${!!connected}"><span class="route-field-label">接入方式</span><b>${esc(mode)}</b>${wire ? `<small class="route-protocol">${esc(wire)}</small>` : ''}</div>
      <div class="route-target"><span class="route-field-label">配置目标</span><strong>${esc(target)}</strong><code title="${esc(modelTitle + ' · ' + model)}">${esc(model)}</code>${f.direct && f.lv.base_url ? `<small class="route-address mono">${esc(f.lv.base_url)}</small>` : ''}</div>
      <div class="route-actions"><button type="button" onclick="overviewOpenClient(${handlerArg(app)})">渠道库</button>${!connected && online ? `<button type="button" onclick="overviewGoConnect(${handlerArg(app)})">去接入</button>` : `<button type="button" onclick="overviewOpenClient(${handlerArg(app)},'models')">模型设置</button>`}</div>
    </article>`;
  }).join(''));

  // 接入地址 = "我在哪里填什么"。缺 base 时退回 url(与 routerBase 同口径)。
  // 完整端点清单默认收起:两行基址已经回答了「填什么」,这里只是备查。
  const r = state.router || {};
  const endpoints = [...new Set(Array.isArray(r.endpoints) ? r.endpoints : [])];
  paint('overview-endpoints', [
    ['Claude Code / Anthropic', r.claude_base || r.url || ''],
    ['Codex / OpenAI', r.codex_base || r.url || ''],
  ].map(([label, value]) => `<div class="ov-row"><div class="ov-row-name">${esc(label)}</div>${value ? `<div class="mono">${esc(value)}</div>` : '<div class="ov-state" title="服务端没有返回这个地址">—</div>'}</div>`).join('')
    + (endpoints.length ? `<details class="ov-endpoints-more"><summary>全部端点（${endpoints.length}）</summary><div class="ov-endpoint-list">${endpoints.map(esc).join('<br>')}</div></details>` : ''));

  // 接入向导入口只在还有客户端没写入配置时露面;两个都接好了就没必要占首屏。
  const ready = $('readiness-overview');
  if (ready) ready.hidden = Object.keys(APPS).every(app => { const f = liveFacts(app); return !!(f.healthy && f.lv?.base_url); });
  // 侧栏状态点与这里同源(都读 liveFacts),必须排在 setConnection 之后,
  // 否则一次成功的刷新会先把点画成「未接入」。
  syncClientDots();
  renderOverviewUsage();
}
// 客户端卡的入口只切页面；配置控件仍只在渠道页出现。
function overviewOpenClient(app, pane = 'library') {
  const target = APPS[app] ? app : 'claude';
  if (typeof window.workspaceNavigate === 'function') {
    try { window.workspaceNavigate('providers', target); } catch (e) { console.error(e); }
  } else {
    if (typeof setApp === 'function') setApp(target);
    if (typeof showView === 'function') showView('providers');
  }
  showProviderPane(pane);
  $('provider-show-' + pane).focus();
}
// 「去接入」再把焦点交给向导入口；已配置客户端的「查看渠道」不展开或聚焦向导。
function overviewGoConnect(app) {
  overviewOpenClient(app);
  const entry = document.getElementById('readiness-open');
  if (entry && typeof entry.focus === 'function') entry.focus();
}

function loadOverviewUsage() {
  if (view !== 'overview' || document.hidden || !online) return overviewUsageTask;
  if (overviewUsageTask || (overviewUsageAttempt && Date.now() - overviewUsageAttempt < 60000)) return overviewUsageTask;
  overviewUsageAttempt = Date.now();
  overviewUsageTask = (async () => {
    try {
      // dashboard=1 选择最终状态口径；limit 只缩小明细，不改变 totals 或小时 series。
      const data = await api('/api/usage?range=today&bucket=hour&dashboard=1&limit=1');
      const fields = ['reqs', 'tokens_in', 'tokens_out', 'cache_read'];
      if (!data.totals || !Array.isArray(data.series) || fields.some(k => finiteOrNull(data.totals[k]) === null)
        || data.series.some(row => !/^\d{4}-\d{2}-\d{2}T\d{2}:00/.test(row.t) || fields.some(k => finiteOrNull(row[k]) === null))) {
        throw new Error('小时用量数据不完整');
      }
      overviewUsage = { ...data, series: data.series.slice().sort((a, b) => a.t.localeCompare(b.t)) };
      overviewUsageSync = new Date(); overviewUsageDay = fmtFullTime(overviewUsageSync).slice(0, 10); overviewUsageError = '';
      renderOverviewUsage();
      return true;
    } catch (e) {
      overviewUsageError = e.message;
      renderOverviewUsage();
      return false;
    } finally { overviewUsageTask = null; renderOverviewUsage(); }
  })();
  renderOverviewUsage();
  return overviewUsageTask;
}

function renderOverviewUsage() {
  const status = $('ov-usage-status');
  const stale = !!overviewUsage && (!online || !!overviewUsageError || Date.now() - overviewUsageSync.getTime() > 75000
    || overviewUsageDay !== fmtFullTime(new Date()).slice(0, 10));
  for (const id of ['ov-metric-reqs', 'ov-metric-tokens', 'ov-metric-success']) $(id).dataset.stale = String(stale);
  status.classList.toggle('stale', stale || !!overviewUsageError || !online);
  status.setAttribute('title', [overviewUsageSync && '用量同步于 ' + fmtFullTime(overviewUsageSync), overviewUsageError].filter(Boolean).join('；'));
  if (!overviewUsage) {
    $('ov-success').textContent = '—';
    $('ov-success-note').textContent = overviewUsageError ? '日志用量未读取' : '等待读取请求结果';
    const scope = state ? todayView(state.stats || {}).scope : '';
    const pending = !online ? '本机服务离线，连接恢复后读取今日用量' : overviewUsageError ? '今日用量读取失败；每分钟自动重试' : '正在读取今日用量…';
    status.textContent = pending + (scope ? `；请求${scope}，不是全天` : '');
    return;
  }
  const t = overviewUsage.totals, source = overviewUsage.scope?.source === 'memory' ? '内存窗口'
    : overviewUsage.scope?.source === 'gateway+local' ? '网关与客户端本地用量' : '本机日志';
  const tokenTotal = Number(t.tokens_in) + Number(t.tokens_out) + Number(t.cache_read);
  $('ov-reqs').textContent = fmtCount(t.reqs);
  $('ov-reqs').setAttribute('title', `今天（本地日历日）当前可用${source}的请求数；用量快照 ${fmtFullTime(overviewUsageSync)}`);
  $('ov-reqs-scope').textContent = source === '内存窗口' ? source : '';
  $('ov-token-total').textContent = fmtTok(tokenTotal);
  $('ov-token-total').setAttribute('title', `新增输入 ${fmtCount(t.tokens_in)} / 输出 ${fmtCount(t.tokens_out)} / 缓存读取 ${fmtCount(t.cache_read)}；合计 ${fmtCount(tokenTotal)} Tokens`);
  $('ov-tokens').textContent = `新增输入 ${fmtTok(t.tokens_in)} / 输出 ${fmtTok(t.tokens_out)} / 缓存读取 ${fmtTok(t.cache_read)}`;
  $('ov-tokens').setAttribute('title', $('ov-token-total').getAttribute('title'));
  $('ov-success').textContent = fmtPct(t.ok_rate);
  $('ov-success').setAttribute('title', '按今日已记录的请求最终状态计算；断流与取消计为失败，本地未记录状态的用量不参与成功率。');
  const unknown = Number(overviewUsage.dashboard?.outcomes?.unknown) || 0;
  $('ov-success-note').textContent = unknown ? `${fmtCount(overviewUsage.scope.status_samples)} 次状态样本 · ${fmtCount(unknown)} 次状态未知`
    : Number(t.reqs) ? `今日 ${fmtCount(t.reqs)} 次请求` : '今日暂无请求';
  status.textContent = stale ? `用量数据过期，保留 ${fmtWhen(overviewUsageSync)} 快照；每分钟自动重试`
    : overviewUsageTask ? '今日用量更新中…' : `${source} · 用量同步 ${fmtWhen(overviewUsageSync)}`;
  renderOverviewTrend('ov-req-trend', overviewUsage.series, 'reqs');
  renderOverviewTrend('ov-token-trend', overviewUsage.series, 'tokens');
  const rows = overviewUsage.series.map(row => `<tr><th scope="row">${esc(row.t.slice(11, 16))}</th><td class="num">${fmtCount(row.reqs)}</td><td class="num">${fmtCount(row.tokens_in)}</td><td class="num">${fmtCount(row.tokens_out)}</td><td class="num">${fmtCount(row.cache_read)}</td><td class="num">${fmtCount(Number(row.tokens_in) + Number(row.tokens_out) + Number(row.cache_read))}</td></tr>`).join('')
    || '<tr><td colspan="6">今日暂无小时数据</td></tr>';
  const table = $('ov-hourly-rows');
  if (table._html !== rows) { table.innerHTML = rows; table._html = rows; }
}

// YYYY-MM-DDTHH:00 是路由器本地墙钟标签,不是带时区的时刻；按 UTC 字面字段建民用小时轴,
// 避免浏览器所在地的 DST 把一个服务端小时折叠掉。其他标签仍沿用 Date.parse。
function overviewHourIndex(label) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):00$/.exec(label);
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4])) : Date.parse(label);
}
// 两个小图各画自己的量级，零基线不变；成功率和会话没有小时历史，不生成曲线。
function renderOverviewTrend(id, series, metric) {
  const el = $(id);
  const points = series.map(row => ({ t: row.t, time: overviewHourIndex(row.t), value: metric === 'reqs' ? Number(row.reqs)
    : Number(row.tokens_in) + Number(row.tokens_out) + Number(row.cache_read) }));
  const key = JSON.stringify(points);
  if (el._plotKey === key) return;
  el._plotKey = key; el._points = points; el._metric = metric; el.dataset.hover = 'false';
  if (!points.length) { el.innerHTML = '<span class="ov-data-status">今日暂无小时数据</span>'; el.setAttribute('aria-label', `今日每小时${metric === 'reqs' ? '请求' : 'Tokens'}：今日暂无小时数据；下方有小时数据表。`); return; }
  const max = Math.max(1, ...points.map(p => p.value));
  const firstTime = points[0].time, lastTime = points[points.length - 1].time, span = lastTime - firstTime;
  points.forEach(p => { p.x = span ? 5 + (p.time - firstTime) * 210 / span : 110; p.y = 29 - p.value * 23 / max; });
  // Missing buckets remain visually missing: separate line/area runs instead of inventing zeros or bridging gaps.
  const segments = [];
  for (const point of points) {
    const current = segments.at(-1);
    if (!current || point.time - current.at(-1).time !== 3600000) segments.push([point]);
    else current.push(point);
  }
  const pathFor = segment => segment.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');
  const linePaths = segments.map(segment => `<path class="ov-trend-line" d="${pathFor(segment)}"/>`).join('');
  const isolatedPoints = segments.filter(segment => segment.length === 1).flat()
    .map(point => `<circle class="ov-trend-break-dot" cx="${point.x}" cy="${point.y}" r="4"/>`).join('');
  const areaPaths = segments.filter(segment => segment.length > 1).map(segment => {
    const path = pathFor(segment), start = segment[0], end = segment.at(-1);
    return `<path class="ov-trend-area" d="${path} L${end.x.toFixed(2)},29 L${start.x.toFixed(2)},29 Z"/>`;
  }).join('');
  const last = points[points.length - 1], unit = metric === 'reqs' ? '请求' : 'Tokens';
  el.innerHTML = `<svg viewBox="0 0 220 34" preserveAspectRatio="none" role="img" aria-label="今日每小时${unit}，从零开始"><line class="ov-trend-baseline" x1="0" y1="29" x2="220" y2="29"/>${areaPaths}${linePaths}${isolatedPoints}<line class="ov-trend-crosshair" x1="${last.x}" y1="2" x2="${last.x}" y2="31"/><circle class="ov-trend-dot" cx="${last.x}" cy="${last.y}" r="4"/></svg>
    <div class="ov-trend-axis"><span>${esc(points[0].t.slice(11, 16))}</span><span>${esc(last.t.slice(11, 16))}</span></div><span class="ov-trend-tip" role="tooltip"></span>`;
  el._pointIndex = points.length - 1;
  el.setAttribute('aria-label', `今日每小时${unit}，零基线；最近 ${last.t.slice(11, 16)}：${fmtCount(last.value)} ${unit}。左右方向键查看；下方有小时数据表。`);
}
function overviewInspectTrend(id, index) {
  const el = $(id), points = el._points || [];
  if (!points.length) return;
  const i = Math.max(0, Math.min(points.length - 1, index)), p = points[i];
  el._pointIndex = i; el.dataset.hover = 'true';
  const cross = el.querySelector('.ov-trend-crosshair'), dot = el.querySelector('.ov-trend-dot'), tip = el.querySelector('.ov-trend-tip');
  cross.setAttribute('x1', p.x); cross.setAttribute('x2', p.x);
  dot.setAttribute('cx', p.x); dot.setAttribute('cy', p.y);
  const text = `${p.t.slice(11, 16)} · ${fmtCount(p.value)}${el._metric === 'reqs' ? ' 次请求' : ' Tokens'}`;
  tip.textContent = text;
  const width = el.getBoundingClientRect().width, tipWidth = tip.offsetWidth || 0;
  const left = Math.max(8, Math.min(p.x / 220 * width - tipWidth / 2, width - tipWidth - 8));
  tip.style.left = `${Math.round(left)}px`;
  el.setAttribute('aria-label', text + '；左右方向键查看，下方有小时数据表。');
}
for (const id of ['ov-req-trend', 'ov-token-trend']) {
  const el = $(id);
  el.addEventListener('pointermove', e => {
    if (!el._points?.length) return;
    const box = el.getBoundingClientRect(), x = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)) * 220;
    const points = el._points;
    const nearest = points.reduce((best, point, index) => Math.abs(point.x - x) < Math.abs(points[best].x - x) ? index : best, 0);
    overviewInspectTrend(id, nearest);
  });
  el.addEventListener('focus', () => overviewInspectTrend(id, el._pointIndex));
  el.addEventListener('keydown', e => {
    if (!el._points?.length || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    overviewInspectTrend(id, e.key === 'Home' ? 0 : e.key === 'End' ? el._points.length - 1 : el._pointIndex + (e.key === 'ArrowRight' ? 1 : -1));
  });
  const clear = () => { if (el._points?.length) overviewInspectTrend(id, el._points.length - 1); el.dataset.hover = 'false'; };
  el.addEventListener('pointerleave', clear); el.addEventListener('blur', clear);
}
