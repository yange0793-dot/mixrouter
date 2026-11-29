'use strict';
let piSnapshot = null, piDraft = null, piLoading = false, piSaving = false;
let piReadError = '', piMessage = '', piMessageKind = '', piConflict = false, piEditRevision = 0;
let piLoadTask = null, piWriteTask = null, piSyncing = false, piPane = 'library';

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
function showPiPane(pane) {
  piPane = pane === 'models' ? 'models' : 'library';
  for (const name of ['library', 'models']) {
    $(name === 'library' ? 'pi-library-host' : 'pi-models-pane').hidden = name !== piPane;
    $('pi-show-' + name).setAttribute('aria-pressed', String(name === piPane));
  }
}
function piNewDraft(snapshot) {
  return { model: snapshot.selected, thinking_level: snapshot.thinking_level || '',
    revision: snapshot.revision, dirty: false, thinkingDirty: false,
    baseModel: snapshot.selected, baseThinking: snapshot.thinking_level || '' };
}
function piRebaseDraft(snapshot) {
  piDraft.revision = snapshot.revision;
  piDraft.baseModel = snapshot.selected;
  piDraft.baseThinking = snapshot.thinking_level || '';
}
function piConnectionKnown() {
  return online && !piReadError && piSnapshot?.status === 'ready' && piSnapshot.connected;
}
function piActiveProviderId() {
  return piSnapshot?.models.find(model => model.id === piSnapshot.selected)?.provider_id || '';
}
function piProviderCandidate(id) {
  const models = (piSnapshot?.models || []).filter(model => model.provider_id === id && model.id.includes('/'));
  const current = piSnapshot?.models.find(model => model.id === piSnapshot.selected);
  return models.find(model => model.id === piDraft?.model)
    || models.find(model => model.id === piSnapshot.selected)
    || models.find(model => model.model === current?.model) || models[0];
}
function piCanWrite() {
  return online && !piLoading && !piSaving && !piReadError && !piHasConflict() && piSnapshot?.status === 'ready';
}
function piCatalogSyncable(snapshot) {
  return typeof snapshot?.revision === 'string'
    && (snapshot.status === 'ready' || snapshot.models.length === 0);
}
function piCanApplyProvider(id) {
  return piCanWrite() && !!piProviderCandidate(id);
}
function piThinkingValid(model = piDraft?.model) {
  return !piDraft?.thinkingDirty || !piDraft.thinking_level
    || !!piSnapshot?.models.find(item => item.id === model)?.thinking_levels?.includes(piDraft.thinking_level);
}
function piHasConflict() {
  return piConflict || !!(piDraft && piSnapshot && piDraft.revision !== piSnapshot.revision);
}
function piCanSave() {
  return piCanWrite() && piDraft && piThinkingValid()
    && piSnapshot.models.some(m => m.id === piDraft.model)
    && (piDraft.dirty || !piSnapshot.connected);
}
function piModelGroup(model) {
  const slash = model.id.indexOf('/'), separator = model.name.indexOf(' · ');
  if (slash < 0) return { provider: model.id.startsWith('mixr-') ? '@slots' : '@router',
    name: model.id.startsWith('mixr-') ? '模型槽位' : 'MixRouter',
    label: model.id.startsWith('mixr-') ? model.id.slice(5) : model.name };
  return { provider: model.provider_id || model.id.slice(0, slash),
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
  $('pi-current-model').textContent = current?.model || current?.name || snapshot?.selected || '未选择';
  $('pi-current-model').title = snapshot?.selected || '';
  const currentProvider = typeof providers === 'function' ? providers('claude').find(p => p.id === current?.provider_id) : null;
  $('pi-current-provider').textContent = currentProvider?.name || (current ? piModelGroup(current).name : '未选择');
  $('pi-current-thinking').textContent = snapshot?.thinking_level || '客户端默认';
  $('pi-new-provider').disabled = !online;
  $('pi-catalog-status').textContent = !snapshot ? '模型目录读取中…'
    : snapshot.catalog_changed ? `${models.length} 个候选模型 · 目录待同步` : `${models.length} 个候选模型 · 目录已同步`;
  $('pi-catalog-status').dataset.kind = snapshot?.catalog_changed ? 'warn' : '';
  $('pi-sync').disabled = !online || piLoading || piSaving || !!piReadError || !piCatalogSyncable(snapshot);
  $('pi-sync').textContent = piSyncing ? '同步中…' : '同步模型目录';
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
    if (chosen && !models.some(m => m.id === chosen)) choices.push({ id: chosen, name: `${chosen}（不在当前目录中）` });
    const html = choices.map(m => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
    if (select.innerHTML !== html) select.innerHTML = html;
    select.value = chosen;
  }
  providerSelect.disabled = !online || piSaving || snapshot?.status !== 'ready' || !models.length;
  select.disabled = providerSelect.disabled || !chosenGroup;
  const thinking = $('pi-thinking');
  const levels = models.find(model => model.id === chosen)?.thinking_levels || [];
  if (document.activeElement !== thinking) {
    const value = piDraft?.thinking_level || '';
    const options = ['', ...levels];
    if (value && !options.includes(value)) options.push(value);
    const html = options.map(level => `<option value="${esc(level)}">${esc(level
      ? level + (!levels.includes(level) ? '（当前值，保持不变）' : '') : '客户端默认 / 保持当前')}</option>`).join('');
    if (thinking.innerHTML !== html) thinking.innerHTML = html;
    thinking.value = value;
  }
  thinking.disabled = select.disabled || !levels.length;
  $('pi-reload').disabled = !online || piLoading || piSaving;
  $('pi-save').disabled = !piCanSave();
  $('pi-save').textContent = piSaving ? '正在保存…' : '保存';
  let message = piMessage, kind = piMessageKind;
  if (!online) { message = '控制台离线，模型选择已保留；恢复连接后可保存。'; kind = 'warn'; }
  else if (piSaving) { message = piSyncing ? '正在同步 Pi 模型目录…' : '正在写入 Pi 配置…'; kind = ''; }
  else if (piReadError) { message = `读取失败：${piReadError}。模型选择已保留，可重新读取。`; kind = 'error'; }
  else if ((snapshot?.status === 'unavailable' || snapshot?.status === 'missing') && !piMessage) {
    message = snapshot.error || (snapshot.status === 'missing' ? '未找到 Pi 模型配置。' : 'Pi 配置不可用。'); kind = 'warn';
  } else if (piHasConflict()) {
    message = `${piMessageKind === 'error' ? piMessage + ' ' : ''}配置已变化，模型选择已保留；请重新读取最新配置，核对后再保存。`; kind = 'warn';
  } else if (!piThinkingValid()) {
    message = '所选模型不支持草稿中的推理强度，请重新选择。'; kind = 'warn';
  } else if (!message) {
    message = !snapshot ? '正在读取 Pi 配置…' : !models.length ? '暂无可用模型，请新建或启用渠道并登记模型。'
      : piDraft?.dirty ? '模型选择尚未保存。'
      : !snapshot.connected ? '保存后将写入 Pi 独立地址和默认模型，重新打开 Pi 后生效。' : '已读取 Pi 配置。';
  }
  $('pi-status').textContent = message;
  $('pi-status').dataset.kind = kind;
  if (view === 'pi' && typeof renderProviders === 'function') renderProviders();
}
function loadPiConfig(manual = true) {
  if (!online || piSaving || (!manual && view !== 'pi')) return;
  if (piLoadTask) return piLoadTask;
  piLoading = true;
  const edit = piEditRevision;
  renderPiConfig();
  piLoadTask = (async () => { try {
    const next = piConfigPayload(await api('/api/pi/config'));
    const preserve = piDraft && (piDraft.dirty || edit !== piEditRevision
      || document.activeElement === $('pi-model') || document.activeElement === $('pi-provider')
      || document.activeElement === $('pi-thinking'));
    if (piSnapshot?.revision !== next.revision && piMessageKind === 'ok') { piMessage = ''; piMessageKind = ''; }
    piSnapshot = next; piReadError = '';
    if (!preserve) piDraft = piNewDraft(next);
    else if (manual && edit === piEditRevision) piRebaseDraft(next);
    if (manual && edit === piEditRevision) {
      piConflict = false;
      piMessage = preserve ? '已重新读取配置，模型选择已保留；请核对后保存。' : '';
      piMessageKind = '';
    }
  } catch (e) { piReadError = e.message; }
  finally { piLoading = false; piLoadTask = null; renderPiConfig(); }
  })();
  return piLoadTask;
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
function setPiThinking(level) {
  if (!online || piSaving || piSnapshot?.status !== 'ready' || !piDraft) return;
  piDraft.thinking_level = level;
  piDraft.thinkingDirty = !!level;
  piDraft.dirty = true; piEditRevision++;
  piMessage = ''; piMessageKind = '';
  renderPiConfig();
}
function savePiConfig() {
  if (!piCanSave()) { renderPiConfig(); return; }
  return writePiSelection(piDraft.model);
}
function applyPiProvider(id) {
  if (!piCanApplyProvider(id)) return;
  const candidate = piProviderCandidate(id);
  // 另一渠道的未保存模型/推理草稿不随卡片操作丢失。
  const preserve = piDraft?.dirty && (piDraft.model !== candidate.id || !piThinkingValid(candidate.id));
  return writePiSelection(candidate.id, preserve);
}
function writePiSelection(model, preserve = false) {
  const revision = piDraft?.revision || piSnapshot.revision;
  const thinking = !preserve && piDraft?.thinkingDirty ? piDraft.thinking_level : '';
  const body = { model, revision, ...(thinking ? { thinking_level: thinking } : {}) };
  piSaving = true; piMessage = ''; piMessageKind = '';
  renderPiConfig();
  piWriteTask = (async () => { try {
    const next = piConfigPayload(await api('/api/pi/config', { method: 'POST', body: JSON.stringify(body) }));
    if (next.status !== 'ready' || !next.connected || next.selected !== model || (thinking && next.thinking_level !== thinking)) {
      throw new Error(next.error || '返回的接入状态或默认模型与保存内容不一致，请重新读取核对');
    }
    piSnapshot = next;
    if (preserve) piRebaseDraft(next);
    else piDraft = piNewDraft(next);
    piConflict = false; piReadError = '';
    piMessage = '已写入 Pi 配置：独立接入地址和默认模型已保存，重新打开 Pi 后生效。'
      + (preserve ? '未保存的模型与推理草稿已保留。' : '');
    piMessageKind = 'ok';
  } catch (e) {
    if (e.status === 409) piConflict = true;
    piMessage = `保存失败：${e.message}。模型选择已保留。`; piMessageKind = 'error';
  } finally { piSaving = false; piWriteTask = null; renderPiConfig(); }
  })();
  return piWriteTask;
}
async function syncPiCatalog(afterMutation = false) {
  // 渠道写入可能碰上轮询或一次 Pi 保存；等它结束再读新的 revision。
  if (afterMutation) await Promise.all([piLoadTask, piWriteTask]);
  if (!online || piLoading || piSaving) {
    if (afterMutation) {
      piMessage = '渠道已保存，Pi 模型目录尚未同步；恢复连接后请同步模型目录。'; piMessageKind = 'error';
      renderPiConfig(); toast(piMessage, 'err');
    }
    return;
  }
  piSaving = true; piSyncing = true; piMessage = ''; piMessageKind = '';
  renderPiConfig();
  piWriteTask = (async () => { try {
    const fresh = piConfigPayload(await api('/api/pi/config'));
    piSnapshot = fresh; piReadError = '';
    if (!piCatalogSyncable(fresh)) throw new Error(fresh.error || 'Pi 配置不可用');
    const rebase = !piConflict && (!piDraft
      || (piDraft.baseModel === fresh.selected && piDraft.baseThinking === (fresh.thinking_level || '')));
    const next = piConfigPayload(await api('/api/pi/config', {
      method: 'POST', body: JSON.stringify({ revision: fresh.revision, sync: true }),
    }));
    if (!piCatalogSyncable(next) || next.selected !== fresh.selected
      || (next.thinking_level || '') !== (fresh.thinking_level || '') || next.catalog_changed) {
      throw new Error('同步结果与目录或原默认设置不一致，请重新读取核对');
    }
    piSnapshot = next;
    if (!piDraft) piDraft = piNewDraft(next);
    else if (rebase) piRebaseDraft(next);
    else piConflict = true;
    piMessage = 'Pi 模型目录已同步，默认模型与推理强度保持不变。'
      + (piDraft.dirty ? '未保存草稿已保留。' : '');
    piMessageKind = 'ok';
  } catch (e) {
    if (e.status === 409) piConflict = true;
    piMessage = `${afterMutation ? '渠道已保存；' : ''}Pi 模型目录同步失败：${e.message}。草稿已保留。`;
    piMessageKind = 'error';
    if (afterMutation) toast(piMessage, 'err');
  } finally { piSaving = false; piSyncing = false; piWriteTask = null; renderPiConfig(); }
  })();
  return piWriteTask;
}
renderPiConfig();
