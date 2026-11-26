'use strict';
const path = require('node:path');
const { createRequestLog } = require('./request-log');
const { createUsageSummary } = require('../usage/summary');
const { createLocalSessionUsage } = require('../usage/local-sessions');
const { createCodexTelemetry } = require('../usage/codex-telemetry');
const { createProviderTiming } = require('../usage/provider-timing');
const { sweepLogs } = require('../log-retention');

function createObservability({ config, getStore, channelSecrets }) {
  const { LOG_FILE, DATA_DIR, LOG_ROTATE_BYTES, RING_SIZE, LOG_RETAIN_DAYS, CLAUDE_SETTINGS,
    RETENTION_SWEEP_EVERY_MS, RETENTION_CATCHUP_MS } = config;
  const requestLog = createRequestLog({
    file: LOG_FILE, capacity: RING_SIZE, maxBytes: LOG_ROTATE_BYTES, secrets: channelSecrets,
    retentionDays: config.REQUEST_LOG_RETAIN_DAYS,
    maxEntries: config.REQUEST_LOG_MAX_ENTRIES,
    compress: config.LOG_COMPRESS,
    onError: (error, ctx) => console.error(`[log] ${ctx.op} 落盘失败(${ctx.file}): ${error.message}`),
  });

  const codexTelemetry = createCodexTelemetry({
    file: path.join(path.dirname(LOG_FILE), 'codex-telemetry.jsonl'),
    retentionDays: config.REQUEST_LOG_RETAIN_DAYS, maxEntries: config.REQUEST_LOG_MAX_ENTRIES,
    onError: error => console.error(`[codex-telemetry] ${error.message}`),
  });
  const usageSummary = createUsageSummary({
    file: LOG_FILE,                             // 磁盘:requests.jsonl 及其轮转归档
    memoryEntries: () => requestLog.list({ limit: Number.MAX_SAFE_INTEGER }).logs,
    providerTiming: createProviderTiming({
      file: path.join(path.dirname(LOG_FILE), 'provider-timing.json'),
      authFile: path.join(DATA_DIR, '.run', 'provider-timing-auth.json'),
      getProviders: getStore, retentionDays: config.REQUEST_LOG_RETAIN_DAYS,
      maxEntries: config.REQUEST_LOG_MAX_ENTRIES,
    }),
    localUsage: createLocalSessionUsage({
      codexHome: path.dirname(config.CODEX_CONFIG), claudeHome: path.dirname(CLAUDE_SETTINGS),
      dshHome: config.DSH_HOME,
      configFile: config.CODEX_CONFIG, getProviders: getStore,
      retentionDays: config.REQUEST_LOG_RETAIN_DAYS, maxEntries: config.REQUEST_LOG_MAX_ENTRIES,
      telemetry: codexTelemetry,
    }),
  });

  function sweepLogsNow(trigger) {
    if (LOG_RETAIN_DAYS <= 0) return null;
    const r = sweepLogs({ directory: path.dirname(LOG_FILE), retainDays: LOG_RETAIN_DAYS });
    if (r.errors && r.errors.length) console.error(`[retention] 日志清理有失败项(${trigger}): ${r.errors.join(', ')}`);
    else if (r.responses && (r.responses.removed || r.responses.truncated)) console.log(`[retention] ${trigger}:清理 responses 归档 ${r.responses.removed} 个(约 ${Math.round((r.responses.bytes || 0) / 1048576)}MB,保留 ${LOG_RETAIN_DAYS} 天)${r.responses.truncated ? ',单轮限额已满,稍后继续' : ''}`);
    return r;
  }
  let retentionTimer = null;
  function retentionTick() {
    requestLog.maintenance();
    codexTelemetry.maintenance().catch(error => console.error(`[codex-telemetry] ${error.message}`));
    const r = sweepLogsNow('周期');
    if (r && r.responses && r.responses.truncated) { scheduleRetention(RETENTION_CATCHUP_MS); return; }
    scheduleRetention(RETENTION_SWEEP_EVERY_MS);
  }
  function scheduleRetention(ms) {
    if (retentionTimer) clearTimeout(retentionTimer);
    retentionTimer = setTimeout(retentionTick, ms);
    if (retentionTimer.unref) retentionTimer.unref();   // 别用清理定时器钉住进程退出
  }
  function startLogRetention() {
    if (retentionTimer) return;
    requestLog.restoreRecent();
    const first = sweepLogsNow('启动');
    scheduleRetention(first && first.responses && first.responses.truncated ? RETENTION_CATCHUP_MS : RETENTION_SWEEP_EVERY_MS);
  }


  return { requestLog, codexTelemetry, usageSummary, sweepLogsNow, startLogRetention,
    stopLogRetention() { clearTimeout(retentionTimer); retentionTimer = null; },
    async flush() { await requestLog.flush(); await codexTelemetry.flush(); } };
}

module.exports = { createObservability };
