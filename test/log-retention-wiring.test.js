'use strict';
// mixrouter 侧日志保留接线的回归:确认 startLogRetention() 会用**服务实际的数据目录**
// (MIXR_DATA_DIR/logs)清一次,且可重入(已起定时器后再调不重复清、不抛)。
// 全程只用 mkdtemp 临时目录 + 内存,不碰现役 logs/、不读真实渠道、不起常驻端口。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-retention-wiring-'));
process.env.MIXR_DATA_DIR = root;
process.env.MIXR_LOG_RETAIN_DAYS = '2';
const logs = path.join(root, 'logs');
fs.mkdirSync(logs, { recursive: true });
const DAY = 24 * 3600 * 1000;
const now = Date.now();
const line = ts => JSON.stringify({ ts: new Date(ts).toISOString(), app: 'claude', status: 200 });
const archive = (ms, hex = 'a'.repeat(32)) => `${ms}-${hex}`;
// 三份产物:一个超期归档、一个窗内归档、一份「一旧一新两行」的活跃日志
fs.mkdirSync(path.join(logs, 'responses', archive(now - 3 * DAY)), { recursive: true });
fs.mkdirSync(path.join(logs, 'responses', archive(now - 1 * DAY)), { recursive: true });
fs.writeFileSync(path.join(logs, 'requests.jsonl'), [line(now - 3 * DAY), line(now - 1 * DAY)].join('\n') + '\n');

const mixr = require('../mixrouter.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('startLogRetention 用 MIXR_DATA_DIR/logs 清一次:旧归档删、窗内留、活跃日志路径仍在', () => {
  mixr.startLogRetention();
  assert.equal(fs.existsSync(path.join(logs, 'responses', archive(now - 3 * DAY))), false, '启动清理应删超期归档');
  assert.equal(fs.existsSync(path.join(logs, 'responses', archive(now - 1 * DAY))), true, '窗内归档保留');
  const kept = fs.readFileSync(path.join(logs, 'requests.jsonl'), 'utf8').trim().split('\n');
  assert.equal(kept.length, 1, '超期行删、窗内行留');
  assert.equal(JSON.parse(kept[0]).app, 'claude');
  assert.equal(fs.existsSync(path.join(logs, 'requests.jsonl')), true, '活跃日志路径必须始终存在');
});

test('可重入:已起定时器后再调不重复清、不抛', () => {
  assert.equal(mixr.startLogRetention(), undefined, '第二次调用应早退');
});
