'use strict';
// 手动绑定只认完整客户端会话 ID。同内容的指纹/匿名记录不能安全地固定账号。
const { hasCtlChar } = require('./headers');
const { activeKeyId, resolveKey } = require('./keys');

function canBindSession(key, app) {
  const prefix = app === 'claude' ? 'cc:' : app === 'codex' ? 'cx:' : '';
  return !!prefix && typeof key === 'string' && key.startsWith(prefix)
    && !!key.slice(prefix.length).trim() && !hasCtlChar(key);
}

function sessionBindingOf(key, row, app) {
  const binding = row?.session_binding;
  return binding && (row.app || 'claude') === app && canBindSession(key, app)
    ? { provider: binding.provider, key_id: binding.key_id || '' } : null;
}

function sessionBindingProvider(group, id) {
  const matches = group.filter(provider => provider.id === id);
  return matches.length === 1 ? matches[0] : null;
}

// 返回请求私有的渠道副本；绝不改渠道生效 Key，也不把明文写入会话配置。
function sessionKeyChoice(provider, binding) {
  const pinned = !!binding.key_id;
  const key = pinned ? resolveKey(provider, binding.key_id) : resolveKey(provider, activeKeyId(provider));
  return key && {
    provider: { ...provider, api_key: key.key }, key_id: key.id,
    key_source: pinned ? 'session_binding' : 'provider_active', pinned,
  };
}

const unavailableSessionKey = '会话绑定的 Key 不可用，请在控制台的「会话」中重新选择';

module.exports = { canBindSession, sessionBindingOf, sessionBindingProvider, sessionKeyChoice, unavailableSessionKey };
