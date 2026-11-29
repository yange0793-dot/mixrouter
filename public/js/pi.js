'use strict';
let piSnapshot = null, piDraft = null, piLoading = false, piSaving = false;
let piReadError = '', piMessage = '', piMessageKind = '', piConflict = false, piEditRevision = 0;

function piConfigPayload(value) {
  if (!value || !['ready', 'missing', 'unavailable'].includes(value.status)
    || !Array.isArray(value.models) || typeof value.selected !== 'string'
    || typeof value.connected !== 'boolean' || typeof value.config_path !== 'string'
    || typeof value.base_url !== 'string' || !(value.revision === null || typeof value.revision === 'string')
    || value.models.some(m => !m || typeof m.id !== 'string' || typeof m.name !== 'string')) {
    throw new Error('Pi 配置数据不完整');
  }
  return value;
}
function piHasConflict() {
  return piConflict || !!(piDraft && piSnapshot && piDraft.revision !== piSnapshot.revision);
}
function piCanSave() {
  return online && !piLoading && !piSaving && !piReadError && !piHasConflict()
    && piSnapshot?.status === 'ready' && piDraft
    && piSnapshot.models.some(m => m.id === piDraft.model)
    && (piDraft.dirty || !piSnapshot.connected);
}
function piModelGroup(model) {
  const slash = model.id.indexOf('/'), separator = model.name.indexOf(' · ');
  if (slash < 0) return { provider: model.id.startsWith('mixr-') ? '@slots' : '@router',
    name: model.id.startsWith('mixr-') ? '模型槽位' : 'MixRouter',
    label: model.id.startsWith('mixr-') ? model.id.slice(5) : model.name };
  return { provider: model.id.slice(0, slash),
    name: separator > 0 ? model.name.slice(0, separator) : model.id.slice(0, slash),
    label: separator > 0 ? model.name.slice(separator + 3)
      : model.name === model.id ? model.id.slice(slash + 1) : model.name };
}
function renderPiConfig() {
  if (!$('view-pi')) return;
  const snapshot = piSnapshot, models = snapshot?.models || [];
  const known = online && !piReadError && snapshot?.status === 'ready';
  const connection = !online ? '控制台离线，接入状态待确认'
    : piReadError ? '读取失败，接入状态待确认'
    : !snapshot ? '正在读取 Pi 配置…'
    : snapshot.status === 'missing' ? '未找到 Pi 模型配置'
    : snapshot.status === 'unavailable' ? 'Pi 配置不可用'
    : snapshot.connected ? '已接入 Pi 独立地址' : '尚未接入 Pi 独立地址';
  $('pi-connection-status').textContent = connection;
  $('pi-connection-status').dataset.kind = known && snapshot.connected ? 'ok' : 'warn';
  const nav = $('nav-pi');
  nav.dataset.conn = known && snapshot.connected ? 'on' : 'off';
  nav.title = connection;
  $('pi-base-url').textContent = snapshot?.base_url || '—';
  $('pi-config-path').textContent = snapshot?.config_path || '—';
  $('pi-settings-row').hidden = !snapshot?.settings_path;
  $('pi-settings-path').textContent = snapshot?.settings_path || '';
  const current = models.find(m => m.id === snapshot?.selected);
  $('pi-current-model').textContent = snapshot?.selected ? (current?.name || snapshot.selected) : '未选择 MixRouter 模型';
  $('pi-current-model').title = snapshot?.selected || '';
  const select = $('pi-model'), chosen = piDraft?.model || '';
  const providerSelect = $('pi-provider');
  const groups = new Map(models.map(model => { const group = piModelGroup(model); return [group.provider, group.name]; }));
  const chosenGroup = chosen ? piModelGroup(models.find(model => model.id === chosen) || { id: chosen, name: chosen }) : null;
  if (chosenGroup && !groups.has(chosenGroup.provider)) groups.set(chosenGroup.provider, chosenGroup.name);
  if (document.activeElement !== providerSelect) {
    const html = '<option value="">选择 Provider</option>' + [...groups].map(([id, name]) =>
      `<option value="${esc(id)}">${esc(name)}</option>`).join('');
    if (providerSelect.innerHTML !== html) providerSelect.innerHTML = html;
    providerSelect.value = chosenGroup?.provider || '';
  }
  const filtered = models.filter(model => piModelGroup(model).provider === chosenGroup?.provider);
  $('pi-model-count').textContent = snapshot ? `（${filtered.length} 个）` : '';
  // 焦点仍在原生下拉框时不重建选项；草稿始终沿用编辑开始时的 revision。
  if (document.activeElement !== select) {
    const choices = [{ id: '', name: chosenGroup ? '选择模型' : '先选择 Provider' },
      ...filtered.map(model => ({ id: model.id, name: piModelGroup(model).label }))];
    if (chosen && !models.some(m => m.id === chosen)) choices.push({ id: chosen, name: `${chosen}（不在已导入列表中）` });
    const html = choices.map(m => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
    if (select.innerHTML !== html) select.innerHTML = html;
    select.value = chosen;
  }
  providerSelect.disabled = !online || piSaving || snapshot?.status !== 'ready' || !models.length;
  select.disabled = providerSelect.disabled || !chosenGroup;
  $('pi-reload').disabled = !online || piLoading || piSaving;
  $('pi-save').disabled = !piCanSave();
  $('pi-save').textContent = piSaving ? '正在保存…' : '保存';
  let message = piMessage, kind = piMessageKind;
  if (!online) { message = '控制台离线，模型选择已保留；恢复连接后可保存。'; kind = 'warn'; }
  else if (piSaving) { message = '正在写入 Pi 配置…'; kind = ''; }
  else if (piReadError) { message = `读取失败：${piReadError}。模型选择已保留，可重新读取。`; kind = 'error'; }
  else if (snapshot?.status === 'unavailable' || snapshot?.status === 'missing') {
    message = snapshot.error || (snapshot.status === 'missing' ? '未找到 Pi 模型配置。' : 'Pi 配置不可用。'); kind = 'warn';
  } else if (piHasConflict()) {
    message = '配置已变化，模型选择已保留；请重新读取最新配置，核对后再保存。'; kind = 'warn';
  } else if (!message) {
    message = !snapshot ? '正在读取 Pi 配置…' : !models.length ? '暂无已导入模型。'
      : piDraft?.dirty ? '模型选择尚未保存。'
      : !snapshot.connected ? '保存后将写入 Pi 独立地址和默认模型，重新打开 Pi 后生效。' : '已读取 Pi 配置。';
  }
  $('pi-status').textContent = message;
  $('pi-status').dataset.kind = kind;
}
async function loadPiConfig(manual = true) {
  if (!online || piLoading || piSaving || (!manual && view !== 'pi')) return;
  piLoading = true;
  const edit = piEditRevision;
  renderPiConfig();
  try {
    const next = piConfigPayload(await api('/api/pi/config'));
    const preserve = piDraft && (piDraft.dirty || edit !== piEditRevision
      || document.activeElement === $('pi-model') || document.activeElement === $('pi-provider'));
    if (piSnapshot?.revision !== next.revision && piMessageKind === 'ok') { piMessage = ''; piMessageKind = ''; }
    piSnapshot = next; piReadError = '';
    if (!preserve) piDraft = { model: next.selected, revision: next.revision, dirty: false };
    else if (manual && edit === piEditRevision) piDraft.revision = next.revision;
    if (manual && edit === piEditRevision) {
      piConflict = false;
      piMessage = preserve ? '已重新读取配置，模型选择已保留；请核对后保存。' : '';
      piMessageKind = '';
    }
  } catch (e) { piReadError = e.message; }
  finally { piLoading = false; renderPiConfig(); }
}
function setPiProvider(provider) {
  if (!online || piSaving || piSnapshot?.status !== 'ready' || !piDraft) return;
  const models = piSnapshot.models.filter(model => piModelGroup(model).provider === provider);
  const selected = models.find(model => model.id === piDraft.model) || models[0];
  setPiModel(selected?.id || '');
}
function setPiModel(model) {
  if (!online || piSaving || piSnapshot?.status !== 'ready' || !piDraft) return;
  piDraft.model = model; piDraft.dirty = true; piEditRevision++;
  piMessage = ''; piMessageKind = '';
  renderPiConfig();
}
async function savePiConfig() {
  if (!piCanSave()) { renderPiConfig(); return; }
  const model = piDraft.model, revision = piDraft.revision;
  piSaving = true; piMessage = ''; piMessageKind = '';
  renderPiConfig();
  try {
    const next = piConfigPayload(await api('/api/pi/config', { method: 'POST', body: JSON.stringify({ model, revision }) }));
    if (next.status !== 'ready' || !next.connected || next.selected !== model) {
      throw new Error(next.error || '返回的接入状态或默认模型与保存内容不一致，请重新读取核对');
    }
    piSnapshot = next; piDraft = { model: next.selected, revision: next.revision, dirty: false };
    piConflict = false; piReadError = '';
    piMessage = '已写入 Pi 配置：独立接入地址和默认模型已保存，重新打开 Pi 后生效。'; piMessageKind = 'ok';
  } catch (e) {
    if (e.status === 409) piConflict = true;
    piMessage = `保存失败：${e.message}。模型选择已保留。`; piMessageKind = 'error';
  } finally { piSaving = false; renderPiConfig(); }
}
renderPiConfig();
