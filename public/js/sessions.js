'use strict';
// ---------------- 会话 ----------------
const KIND_LABEL = { header: '会话头', metadata: 'metadata', fingerprint: '内容指纹', anon: '无身份' };
let sessApp = '', sessQuery = '', sessFromLog = false, lastSessHtml = null;
let sessionBindingDraft = null, sessionBindingSaving = false, sessionBindingTrigger = null;
const sessionBindingSupported = s => typeof s?.session_binding_editable === 'boolean';
const sessionBindingsSupported = () => (state?.sessions_binding_capability === 'session-binding-v1')
  || (state?.sessions || []).some(sessionBindingSupported);
const sessionProvider = (app, id) => providers(app).find(p => p.id === id);
const sessionRow = key => state?.sessions?.find(s => s.key === key);
const sessionEnabledKeys = p => (p?.keys || []).filter(k => k.enabled !== false);
const SESSION_KEY_SOURCES = { session_binding: '会话固定', provider_active: '渠道当前', key_fallback: '自动回退', compact: '压缩专用' };
const sessionActualProvider = actual => {
  const groups = actual?.provider_app && ['claude', 'codex'].includes(actual.provider_app) ? [actual.provider_app] : ['claude', 'codex'];
  for (const app of groups) { const provider = sessionProvider(app, actual?.provider); if (provider) return provider; }
  return null;
};
function sessionKeyText(p, id) {
  const label = p?.keys?.find(k => k.id === id)?.label;
  return label && label !== id ? `${label}（${id}）` : id;
}
function sessionBindingCell(s, bindingsSupported) {
  if (!bindingsSupported || !sessionBindingSupported(s)) return '';
  const binding = s.session_binding;
  const p = binding && sessionProvider(s.app || 'claude', binding.provider);
  const text = binding ? `${p?.name || binding.provider} · ${binding.key_id ? 'Key ' + sessionKeyText(p, binding.key_id) : '跟随渠道 Key 策略'}` : '默认路由策略';
  const unavailable = binding && (!p || p.enabled === false || !!binding.key_id && !sessionEnabledKeys(p).some(k => k.id === binding.key_id));
  const action = s.session_binding_editable
    ? `<button class="small sess-bind" id="sess-bind-${esc(encodeURIComponent(s.key))}" type="button" aria-haspopup="dialog" aria-expanded="false" onclick="openSessionBinding(${handlerArg(s.key)})"${online ? '' : ' disabled'} aria-label="编辑 ${esc(s.short)} 的会话绑定">编辑绑定</button>`
    : '<span class="sess-binding-note">没有稳定会话身份，不能绑定。</span>';
  return `<td class="c-binding"><span class="sess-binding-value" title="${esc(text)}">${esc(text)}</span>${unavailable ? '<span class="sess-binding-warning">保存的渠道或 Key 当前不可用</span>' : ''}${action}</td>`;
}
// 只有服务端记了实际请求才算实际落点。actual_source 缺省(旧快照)时以 actual 是否存在为准。
function actualOf(s) {
  if (s.actual_source === 'none') return null;
  return s.actual && typeof s.actual === 'object' ? s.actual : null;
}
// 旧会话的对话名可能是从 system / developer 块里抽出来的(AGENTS.md、<INSTRUCTIONS>、<environment_context> …),
// 不是用户起的标题。显示成一句人话,原文留在 title 和搜索里;后端已改抽取逻辑,这里只兜旧数据。
const SYSTEM_LABEL_RE = /^\s*(?:#\s+(?:AGENTS|CLAUDE)\.md(?=\s|$)|<(?:INSTRUCTIONS|environment_context|user_instructions|system-reminder)(?=[\s/>]|$))/i;
function sessionLabelHtml(label) {
  if (!label) return '<span class="lbl" title="">—</span>';
  if (SYSTEM_LABEL_RE.test(label)) return `<span class="lbl lbl-system" title="${esc(label)}">系统指令，无标题</span>`;
  const text = String(label).replace(/<\/?[a-z][^>]*(?:>|$)/gi, '').replace(/\s+/g, ' ').trim();
  return `<span class="lbl" title="${esc(label)}">${esc(text || '—')}</span>`;
}
// 区分没有记录和有记录但被当前条件筛空。
const sessionFiltered = () => !!sessQuery.trim() || !!sessApp;
function sessionMatches(s, q) {
  const a = actualOf(s);
  return [s.short, s.key, s.label, s.model, s.provider, s.provider_name, a?.model, a?.slot, a?.provider, a?.provider_name]
    .some(x => String(x || '').toLowerCase().includes(q));
}
// 搜索框的输入只准重渲染,不准碰任何数据。曾经有过"压缩控件冒泡事件污染通用路由草稿"的事故,
// 所以这里写死:setSessQuery 只改 sessQuery 这个筛选词,会话、compactDraft 一概不动。
// 过滤后的行数变化只发生在渲染层(state.sessions 始终是服务端那一份)。
function setSessQuery(value) {
  sessQuery = String(value ?? ''); sessFromLog = false;
  renderSessions();
}
function clearSessionFilters() {
  sessQuery = ''; sessApp = ''; sessFromLog = false;
  const sel = $('f-sess-app');
  if (sel) sel.value = '';
  const search = $('sess-search');
  if (search) search.value = '';
  renderSessions();
}
function renderSessions() {
  if (!state) return;
  const all = state.sessions || [];
  const inApp = sessApp ? all.filter(s => (s.app || 'claude') === sessApp) : all;
  const q = sessQuery.trim().toLowerCase();
  const list = sessFromLog ? inApp.filter(s => s.short === sessQuery) : q ? inApp.filter(s => sessionMatches(s, q)) : inApp;
  $('sess-coverage').textContent = '客户端磁盘配置：' + (sessApp ? [sessApp] : ['claude', 'codex'])
    .map(app => `${app === 'claude' ? 'Claude Code' : 'Codex'} · ${liveFacts(app).mode}`).join('；')
    + '。直连请求不经过这里。';
  $('sess-log-match').hidden = !sessFromLog || !list.length;
  if (sessFromLog && list.length) $('sess-log-match').textContent = `按短 ID 匹配到 ${list.length} 个会话。${sessFromLog.slot ? `所选日志命中 ${sessFromLog.slot} 槽。` : ''}${list.length > 1 ? '可用对话名和完整 ID 区分。' : ''}`;

  $('sess-empty').style.display = list.length ? 'none' : '';
  if (list.length) delete $('view-sessions').dataset.empty; else $('view-sessions').dataset.empty = '';
  const noSess = $('sess-empty-title'), hint = $('sess-empty-hint'), action = $('sess-empty-action');
  // 空表要说清是"筛没了"还是"真没有"。会话本身就一条都没有时,任何筛选条件都无关,
  // 文案就不能再劝"清空搜索"——那时给的是发起对话的指引,按钮也不摆。
  if (sessFromLog && !list.length) {
    noSess.textContent = '没有保留的匹配会话';
    hint.textContent = '日志仍在，但当前列表没有这个短 ID 的会话。';
    action.hidden = false; action.textContent = '清除搜索与筛选';
  } else if (!all.length) {
    noSess.textContent = '还没有匹配的会话';
    hint.textContent = '通过 MixRouter 发起请求后，对话会出现在这里；直连不会产生会话记录。';
    action.hidden = true;
  } else if (!list.length && sessionFiltered()) {
    noSess.textContent = '没有匹配当前搜索与筛选的会话';
    hint.textContent = `共 ${all.length} 个会话${sessApp ? `，其中 ${inApp.length} 个属于所选协议组` : ''}；换个关键词，或清空条件看全部。`;
    action.hidden = false; action.textContent = '清除搜索与筛选';
  } else {
    noSess.textContent = '当前协议组没有匹配的会话';
    hint.textContent = `其他协议组还有 ${all.length} 个会话；清空筛选即可看到。`;
    action.hidden = false; action.textContent = '显示全部协议组';
  }
  // 会话表为空时那句"共 N 个会话"只是去重后的数字,下面再给一条看得见短 id 的原始清单:
  // 用户搜完发现没命中,下一步得能盯着 id 核对到底差在哪。只在真的筛空了、且确实有会话时补。
  const why = $('sess-empty-why');
  if (why) {
    const show = !sessFromLog && !!all.length && !list.length && sessionFiltered();
    why.hidden = !show;
    if (show) why.textContent = '现有会话：' + all.map(s => s.short).join('、');
  }
  // 搜索框的值就是用户正在敲的那个草稿,只有与 sessQuery 不一致时才回填(程序化设置/深链)。
  // 5 秒轮询重渲染的是 chips 与表格,永远不会把这个 input 抹掉。
  const search = $('sess-search');
  if (search && search.value !== sessQuery) search.value = sessQuery;

  const withActual = list.filter(s => actualOf(s)).length;
  const bindingsSupported = sessionBindingsSupported();
  $('sess-binding-col').hidden = !bindingsSupported;
  $('sess-binding-head').hidden = !bindingsSupported;
  if (bindingsSupported) $('view-sessions').dataset.bindings = 'true'; else delete $('view-sessions').dataset.bindings;
  $('sess-chips').innerHTML = [
    ['活跃会话', list.length], ['请求', list.reduce((n, s) => n + (s.reqs || 0), 0)], ['有实际请求记录', withActual],
  ].map(([label, value]) => `<div class="chip">${label}<b>${fmtCount(value)}</b></div>`).join('');

  const html = list.map(s => {
    const app = s.app || 'claude';
    return `<tr data-session="${esc(s.short)}" data-session-key="${esc(s.key)}">
      <td class="c-sess"><span class="sess-tag" title="${esc(s.key)}">${esc(s.short)}</span>
        <span class="sess-kind">${esc(KIND_LABEL[s.kind] || s.kind || '')}</span></td>
      <td class="c-app"><span class="badge ${app === 'codex' ? 'info' : 'on'}">${app === 'codex' ? 'OpenAI' : 'Anthropic'}</span></td>
      <td class="c-label">${sessionLabelHtml(s.label)}</td>
      <td class="c-actual">${actualCell(s)}</td>
      <td class="c-usage"><b>${fmtCount(s.reqs || 0)}</b><span title="输入 ${fmtCount(s.inTok || 0)} / 输出 ${fmtCount(s.outTok || 0)} tokens">${fmtTok(s.inTok || 0)} / ${fmtTok(s.outTok || 0)}</span></td>
      <td class="c-active"${s.lastUsed ? ` title="${fmtFullTime(s.lastUsed)}"` : ''}>${fmtWhen(s.lastUsed || null)}</td>
      ${sessionBindingCell(s, bindingsSupported)}
      <td class="c-ops"><div class="sess-acts">
        <button class="small sess-log" onclick="gotoLogs(${handlerArg(s.short)},${handlerArg(app)})" title="查看此协议组和短 ID 的历史请求">日志</button>
        <button class="small danger" onclick="deleteSession(${handlerArg(s.key)})" ${online ? '' : 'disabled'} title="删除这条会话记录">删除</button>
      </div></td></tr>`;
  }).join('');
  // 内容没变就不重写:5 秒轮询每次整表重写会清掉用户正在选中的文字(比如在复制会话 id)。
  if (html === lastSessHtml) return;
  $('sess-body').innerHTML = html; lastSessHtml = html;
}
// 「最近实际请求」这一格。没有记录就是明明白白的「暂无」——
// 绝不拿绑定值或路由预览顶上来充数:用户看到渠道名就会当成真实落点,而 actual 只认真的发出去过的那次。
function actualCell(s) {
  const a = actualOf(s);
  if (!a) return '<span class="actual-cell"><span class="sub">暂无</span></span>';
  const name = a.provider_name || a.provider || s.actual_text || '未知渠道';
  const expected = a.slot && (slotsOf()[s.app || 'claude'] || []).find(row => row.name === a.slot)?.provider;
  const diff = a.provider && expected && a.provider !== expected;
  // 三行各自不换行:渠道 + 状态 → 模型 → 槽位/粘性/时间。信息一条不少,但不再把渠道、
  // 模型、状态、槽位、时间挤成同一段可换行文字(那会把行高撑到六七行)。
  const keyLabel = a.key_id ? sessionKeyText(sessionActualProvider(a), a.key_id) : '';
  const keySource = SESSION_KEY_SOURCES[a.key_source] || (a.key_id ? 'Key 来源未知' : '');
  const actualKey = keyLabel ? `Key ${esc(keyLabel)}${keySource ? ` · ${keySource}` : ''}` : '';
  const meta = [
    a.slot ? `槽位 ${esc(a.slot)}` : '',
    a.sticky ? '粘性' : '',
    actualKey,
    a.ts ? esc(fmtWhen(a.ts)) : '',
  ].filter(Boolean);
  const status = a.status >= 400 ? reqStatusHtml(a) : a.status ? `<span class="req-st-code" title="上游响应头状态；是否完整结束见日志">HTTP ${esc(a.status)}</span>` : '';
  return `<span class="actual-cell${diff ? ' diff' : ''}">
    <span class="sum"><span class="ac-name" title="${esc(name)}">${esc(name)}</span>${status}</span>
    <span class="sub" title="${esc(a.model || '')}">${esc(a.model || '—')}</span>
    ${meta.length ? `<span class="meta">${meta.join(' · ')}</span>` : ''}
    ${diff ? `<span class="sub why" title="${esc(expected)}">与当前槽位目标不同</span>` : ''}</span>`;
}
function sessionBindingDirty() {
  return !!sessionBindingDraft && JSON.stringify(sessionBindingDraft.binding)
    !== JSON.stringify(sessionBindingDraft.original || { provider: '', key_id: '' });
}
function updateSessionBindingActions() {
  for (const s of state?.sessions || []) {
    if (s.session_binding_editable === true) {
      const button = $('sess-bind-' + encodeURIComponent(s.key));
      if (button) button.disabled = !online;
    }
  }
  if (!sessionBindingDraft) return;
  const { app, binding } = sessionBindingDraft;
  const provider = binding.provider && sessionProvider(app, binding.provider);
  const keys = sessionEnabledKeys(provider);
  const saved = sessionRow(sessionBindingDraft.key)?.session_binding;
  const original = sessionBindingDraft.original;
  const savedUnavailable = !!original && (!!saved?.provider && (sessionProvider(app, saved.provider)?.enabled === false
    || !!saved.key_id && !sessionEnabledKeys(sessionProvider(app, saved.provider)).some(k => k.id === saved.key_id)));
  const unavailableSaved = savedUnavailable && JSON.stringify(binding) === JSON.stringify(original)
    || !!binding.provider && (!provider || provider.enabled === false || ![provider.model, ...(provider.models || [])].some(model => typeof model === 'string' && model.trim()))
    || !!binding.key_id && !keys.some(k => k.id === binding.key_id);
  $('sess-binding-provider').disabled = sessionBindingSaving || !online;
  $('sess-binding-key').disabled = sessionBindingSaving || !online || !provider;
  $('sess-binding-cancel').disabled = sessionBindingSaving;
  $('sess-binding-reset').disabled = sessionBindingSaving || !saved;
  $('sess-binding-save').disabled = sessionBindingSaving || !online || !sessionBindingDirty() || unavailableSaved
    || !!binding.provider && (keys.length === 0 || !provider || provider.enabled === false);
}
function renderSessionBindingEditor() {
  if (!sessionBindingDraft) return;
  const { key, app, binding } = sessionBindingDraft;
  const s = sessionRow(key);
  const group = providers(app), provider = group.find(p => p.id === binding.provider);
  const registered = p => [p?.model, ...(p?.models || [])].some(model => typeof model === 'string' && model.trim());
  const savedProvider = s?.session_binding?.provider;
  const providerUnavailable = !!binding.provider && (!provider || provider.enabled === false);
  const providerOptions = '<option value="">默认路由</option>'
    + group.filter(p => p.enabled !== false && registered(p)).map(p => `<option value="${esc(p.id)}">${esc(p.name)}${p.models?.length ? ` · ${esc(p.models[0])}` : p.model ? ` · ${esc(p.model)}` : ''}</option>`).join('')
    + (providerUnavailable ? `<option value="${esc(binding.provider)}" disabled>不可用渠道 · 保留原选择（${esc(sessionProvider(app, binding.provider)?.name || binding.provider)}）</option>` : '')
    + (binding.provider && provider && provider.enabled !== false && !registered(provider)
      ? `<option value="${esc(binding.provider)}" disabled>无登记模型 · 保留原选择（${esc(provider.name || binding.provider)}）</option>` : '');
  if ($('sess-binding-provider').innerHTML !== providerOptions) $('sess-binding-provider').innerHTML = providerOptions;
  $('sess-binding-provider').value = binding.provider;
  const savedProviderDead = !!savedProvider && (!group.find(p => p.id === savedProvider) || group.find(p => p.id === savedProvider)?.enabled === false);
  const savedKey = s?.session_binding?.key_id || '';
  const keyUnavailable = !!savedKey && !(group.find(p => p.id === savedProvider)?.keys || []).some(k => k.id === savedKey && k.enabled !== false);
  const keys = (provider?.keys || []).filter(k => k.enabled !== false);
  const keyOptions = '<option value="">跟随渠道当前 Key / 自动回退</option>'
    + keys.map(k => `<option value="${esc(k.id)}">${esc(k.label || k.id)}（${esc(k.id)}）</option>`).join('')
    + (keyUnavailable && binding.provider === savedProvider && binding.key_id === savedKey
      ? `<option value="${esc(savedKey)}" disabled>不可用 Key · 保留原选择（${esc(sessionKeyText(group.find(p => p.id === savedProvider), savedKey))}）</option>` : '');
  if ($('sess-binding-key').innerHTML !== keyOptions) $('sess-binding-key').innerHTML = keyOptions;
  $('sess-binding-key').value = binding.key_id;
  const original = sessionBindingDraft.original;
  const savedTargetUnavailable = !!original && (savedProviderDead || keyUnavailable);
  const unchangedFromOriginal = JSON.stringify(binding) === JSON.stringify(original || { provider: '', key_id: '' });
  const unavailableSaved = !!original && savedTargetUnavailable && unchangedFromOriginal
    || providerUnavailable && !!binding.provider || !!binding.key_id && !keys.some(k => k.id === binding.key_id);
  const hasEnabledKeys = keys.length > 0;
  const canResolveProvider = !!provider && provider.enabled !== false && registered(provider);
  $('sess-binding-provider').disabled = sessionBindingSaving || !online;
  $('sess-binding-key').disabled = sessionBindingSaving || !online || !provider;
  $('sess-binding-provider').setAttribute('aria-invalid', String(!!unavailableSaved));
  $('sess-binding-key').setAttribute('aria-invalid', String(!!unavailableSaved));
  $('sess-binding-status').classList.toggle('is-warning', !!unavailableSaved);
  $('sess-binding-status').textContent = unavailableSaved
    ? '已保存的渠道或 Key 当前不可用；原选择仍保留。可明确改选其他渠道或使用下方重置为默认。'
    : !provider && binding.provider ? '请选择同协议组的已启用渠道。'
      : provider && !registered(provider) ? '该渠道没有登记模型，不能绑定；请选择其他渠道。'
        : provider && !hasEnabledKeys ? '该渠道暂无可用 Key；请选择配置了可用 Key 的渠道。'
          : !sessionBindingDirty() ? '没有未保存的修改。'
          : '设置仅影响该会话后续经 MixRouter 的普通请求，不改变活动记录、压缩或渠道当前 Key。';
  const canSubmit = !sessionBindingSaving && online && sessionBindingDirty() && !unavailableSaved
    && (!binding.provider || canResolveProvider && hasEnabledKeys);
  $('sess-binding-save').disabled = !canSubmit;
  $('sess-binding-cancel').disabled = sessionBindingSaving;
  $('sess-binding-reset').disabled = sessionBindingSaving || !s?.session_binding;
  $('sess-binding-save').textContent = sessionBindingSaving ? '保存中…' : '保存绑定';
}
function openSessionBinding(key) {
  if (activeDialog || !online) return;
  const s = sessionRow(key);
  if (!s || s.session_binding_editable !== true) return toast('该会话没有可编辑的稳定身份', 'err');
  const binding = s.session_binding ? { provider: s.session_binding.provider, key_id: s.session_binding.key_id || '' } : { provider: '', key_id: '' };
  sessionBindingDraft = { key, app: s.app || 'claude', binding, original: s.session_binding ? { ...binding } : null };
  sessionBindingSaving = false; sessionBindingTrigger = $('sess-bind-' + encodeURIComponent(key));
  sessionBindingTrigger?.setAttribute('aria-expanded', 'true');
  renderSessionBindingEditor();
  showDialog('sess-binding-mask', 'sess-binding-provider');
}
function changeSessionBindingProvider(provider) {
  if (!sessionBindingDraft || sessionBindingSaving) return;
  sessionBindingDraft.binding = { provider: String(provider || ''), key_id: '' };
  renderSessionBindingEditor();
  $('sess-binding-provider').focus();
}
function changeSessionBindingKey(keyId) {
  if (!sessionBindingDraft || sessionBindingSaving) return;
  sessionBindingDraft.binding.key_id = String(keyId || '');
  renderSessionBindingEditor();
}
function resetSessionBinding() {
  if (!sessionBindingDraft || sessionBindingSaving) return;
  sessionBindingDraft.binding = { provider: '', key_id: '' };
  renderSessionBindingEditor();
  $('sess-binding-provider').focus();
}
function closeSessionBinding() {
  if (sessionBindingSaving) return;
  sessionBindingDraft = null; sessionBindingSaving = false;
  hideDialog();
  if (sessionBindingTrigger?.isConnected) {
    sessionBindingTrigger.setAttribute('aria-expanded', 'false');
    sessionBindingTrigger.focus({ preventScroll: true });
  }
  sessionBindingTrigger = null;
}
$('sess-binding-mask').addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  event.preventDefault(); event.stopPropagation(); closeSessionBinding();
});
async function saveSessionBinding() {
  if (!sessionBindingDraft || sessionBindingSaving || !online) return;
  const { key, app, binding } = sessionBindingDraft;
  const s = sessionRow(key), provider = binding.provider && sessionProvider(app, binding.provider);
  if (!s || s.session_binding_editable !== true) return closeSessionBinding();
  if (binding.provider && (!provider || provider.enabled === false)) return toast('请选择同协议组的已启用渠道', 'err');
  if (binding.provider && ![provider.model, ...(provider.models || [])].some(model => typeof model === 'string' && model.trim())) return toast('所选渠道没有登记模型，不能绑定', 'err');
  if (binding.provider && !sessionEnabledKeys(provider).length) return toast('所选渠道没有可用 Key', 'err');
  if (binding.key_id && !sessionEnabledKeys(provider).some(k => k.id === binding.key_id)) return toast('所选 Key 当前不可用，请明确改选', 'err');
  const next = binding.provider ? { provider: binding.provider, key_id: binding.key_id } : null;
  sessionBindingSaving = true; renderSessionBindingEditor();
  try {
    const result = await api('/api/sessions/' + encodeURIComponent(key) + '/binding', { method: 'PUT', body: JSON.stringify({ binding: next }) });
    s.session_binding = result.binding || null;
    sessionBindingDraft = null; sessionBindingSaving = false;
    hideDialog(); sessionBindingTrigger?.setAttribute('aria-expanded', 'false'); sessionBindingTrigger = null;
    renderSessions();
    toast('已保存。会话绑定从此会话下一次普通请求起生效；压缩和活动记录不变。', 'ok');
  } catch (e) {
    sessionBindingSaving = false;
    renderSessionBindingEditor();
    $('sess-binding-status').classList.add('is-warning');
    $('sess-binding-status').textContent = '保存失败：' + e.message + '；当前编辑尚未保存，可重试或取消。';
  }
}
async function deleteSession(key) {
  if (!online) return toast('控制台离线', 'err');
  const s = sessionRow(key);
  const message = sessionBindingSupported(s)
    ? '将删除这条会话活动记录及其会话绑定。历史请求仍可在日志中查看。'
    : '将清除这条会话的活动记录与自动渠道记忆。历史请求仍可在日志中查看。';
  if (!await askConfirm('删除该会话记录', message, '删除记录')) return;
  try { await api('/api/sessions/' + encodeURIComponent(key), { method: 'DELETE' }); toast('已删除会话记录', 'ok'); refresh(); }
  catch (e) { toast('删除失败：' + e.message, 'err'); }
}
async function clearSessions() {
  if (!online) return toast('控制台离线', 'err');
  const message = sessionBindingsSupported()
    ? '将删除所有协议组的会话活动记录及其会话绑定。历史请求仍可在日志中查看。'
    : '将清除所有协议组的活动记录与自动渠道记忆。历史请求仍可在日志中查看。';
  if (!await askConfirm('清空全部会话记录', message, '清空记录')) return;
  try { await api('/api/sessions', { method: 'DELETE' }); toast('已清空会话记录', 'ok'); refresh(); }
  catch (e) { toast('清空失败：' + e.message, 'err'); }
}
function gotoLogs(short, app = '') {
  resetLogFilters();
  $('f-app').value = app;
  $('f-session').value = short;
  $('f-scope').value = 'history';
  showView('diagnostics');
}
function gotoSessionFromLog(app, short, slot = '') {
  sessApp = app; sessQuery = short; sessFromLog = { slot };
  $('f-sess-app').value = app;
  showView('sessions');
}

