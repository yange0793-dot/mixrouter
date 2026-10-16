'use strict';
// 日志保留的行为回归。全部只用 mkdtemp 临时目录 + 本机内存:
// 不碰现役 logs/、不碰真实配置、不连上游、不删任何生产日志。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  sweepLogs, filterTextByAge, rewriteFileByAge, truncateFileByAge, acquireLock,
  jsonLineAge, textLineAge, DAY_MS, ARCHIVE_ID, LOCK_NAME,
} = require('../lib/log-retention');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-retention-'));
const iso = ms => new Date(ms).toISOString();
const NOW = Date.parse('2026-10-06T12:00:00.000Z');
// 明确早于 2 天窗:用 3 天前
const OLD = iso(NOW - 3 * DAY_MS);
const FRESH = iso(NOW - 1 * DAY_MS);
const line = ts => JSON.stringify({ ts, app: 'claude', session: 'FAKE-s', status: 200 });
const archiveName = (ms, hex = 'a'.repeat(32)) => `${ms}-${hex}`;

test('jsonLineAge:取行内 ts;坏行/缺 ts/坏时间一律 null(当保留)', () => {
  assert.equal(jsonLineAge(line(FRESH)), Date.parse(FRESH));
  assert.equal(jsonLineAge('not json'), null);
  assert.equal(jsonLineAge('{"app":"claude"}'), null);
  assert.equal(jsonLineAge('{"ts":"nope"}'), null);
  assert.equal(jsonLineAge(''), null);
});

test('textLineAge:行首 ISO 才算;支持 [tag] 前缀;正文里的日期不算', () => {
  assert.equal(textLineAge(`2026-10-06T12:00:00.000Z hello`), Date.parse('2026-10-06T12:00:00.000Z'));
  assert.equal(textLineAge(`[uncaught] 2026-10-06T12:00:00.000Z boom`), Date.parse('2026-10-06T12:00:00.000Z'));
  assert.equal(textLineAge('stack trace at 2026-10-06T12:00:00.000Z'), null, '正文里的日期不得当成年份判据');
  assert.equal(textLineAge('no timestamp here'), null);
});

test('filterTextByAge:窗内保留、窗外丢弃、空行丢弃、结尾补一个换行', t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'x.jsonl');
  fs.writeFileSync(file, [line(OLD), '', line(FRESH), line(OLD)].join('\n') + '\n');
  const r = filterTextByAge(file, NOW - 2 * DAY_MS, jsonLineAge);
  assert.equal(r.dropped, 2);
  assert.equal(r.kept, 1);
  assert.equal(r.text, line(FRESH) + '\n');
  assert.equal(filterTextByAge(path.join(root, 'missing'), NOW, jsonLineAge), null, '文件不存在返回 null');
});

test('活跃文件(requests.jsonl):旧行删、新行留、文件仍在、mode 不变', t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'requests.jsonl');
  fs.writeFileSync(file, [line(OLD), line(FRESH), line(OLD)].join('\n') + '\n');
  fs.chmodSync(file, 0o600);
  const r = rewriteFileByAge(file, NOW - 2 * DAY_MS, jsonLineAge);
  assert.equal(r.dropped, 2);
  assert.equal(r.kept, 1);
  const kept = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(kept.length, 1);
  assert.equal(JSON.parse(kept[0]).ts, FRESH);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, '重写后 mode 必须跟随原文件');
});

test('轮转文件(requests.jsonl.old):整份都超期时删除,否则只滤行', t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = path.join(root, 'requests.jsonl.old');
  fs.writeFileSync(old, [line(OLD), line(OLD)].join('\n') + '\n');
  let r = rewriteFileByAge(old, NOW - 2 * DAY_MS, jsonLineAge, { deleteWhenEmpty: true });
  assert.equal(r.deleted, true);
  assert.equal(fs.existsSync(old), false, '整份超期应删除轮转文件');

  const mixed = path.join(root, 'requests.jsonl.old');
  fs.writeFileSync(mixed, [line(OLD), line(FRESH)].join('\n') + '\n');
  r = rewriteFileByAge(mixed, NOW - 2 * DAY_MS, jsonLineAge, { deleteWhenEmpty: true });
  assert.equal(r.deleted, undefined);
  assert.equal(fs.existsSync(mixed), true);
  assert.equal(fs.readFileSync(mixed, 'utf8').trim().split('\n').length, 1);
});

test('活跃文件不会因"只剩空内容"被删:空文件落盘而不是 unlink', t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'requests.jsonl');
  fs.writeFileSync(file, line(OLD) + '\n');
  const r = rewriteFileByAge(file, NOW - 2 * DAY_MS, jsonLineAge);
  assert.equal(fs.existsSync(file), true, '活跃日志路径必须始终存在');
  assert.equal(fs.readFileSync(file, 'utf8'), '');
  assert.equal(r.dropped, 1);
});

test('launchd.log:原地截断保留 inode(不 rename,继承的 fd 不飘走)', t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'launchd.log');
  fs.writeFileSync(file, [`${OLD} old boot`, `${FRESH} fresh boot`].join('\n') + '\n');
  const inoBefore = fs.statSync(file).ino;
  const r = truncateFileByAge(file, NOW - 2 * DAY_MS, textLineAge);
  assert.equal(r.dropped, 1);
  assert.equal(r.kept, 1);
  assert.equal(fs.statSync(file).ino, inoBefore, '必须是原地写, inode 不变');
  assert.match(fs.readFileSync(file, 'utf8'), /fresh boot/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /old boot/);
});

test('符号链接不跟随:链接目标不被当作日志处理', t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const real = path.join(root, 'real.jsonl');
  fs.writeFileSync(real, line(OLD) + '\n');
  const link = path.join(root, 'link.jsonl');
  try { fs.symlinkSync(real, link); } catch { return t.skip('本机不支持 symlink'); }
  const r = rewriteFileByAge(link, NOW - 2 * DAY_MS, jsonLineAge);
  assert.equal(r.present, false, '符号链接应被跳过');
  assert.match(fs.readFileSync(real, 'utf8'), /claude/, '链接目标不得被改动');
});

test('sweepLogs:端到端清旧留新,且只碰本模块产物', t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = path.join(root, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'requests.jsonl'), [line(OLD), line(FRESH)].join('\n') + '\n');
  fs.writeFileSync(path.join(logs, 'requests.jsonl.old'), line(OLD) + '\n');
  fs.writeFileSync(path.join(logs, 'launchd.log'), [`${OLD} boot`, `${FRESH} boot2`].join('\n') + '\n');
  // 归档目录:两个超期(删除)、一个窗内(保留)、一个非本模块产物(跳过)
  const resp = path.join(logs, 'responses');
  fs.mkdirSync(path.join(resp, archiveName(NOW - 3 * DAY_MS)), { recursive: true });
  fs.writeFileSync(path.join(resp, archiveName(NOW - 3 * DAY_MS), 'raw-response.bin'), 'x'.repeat(1024));
  fs.mkdirSync(path.join(resp, archiveName(NOW - 5 * DAY_MS)), { recursive: true });
  fs.mkdirSync(path.join(resp, archiveName(NOW - 1 * DAY_MS)), { recursive: true });
  fs.mkdirSync(path.join(resp, 'not-an-archive'), { recursive: true });

  const r = sweepLogs({ directory: logs, retainDays: 2, now: () => NOW });
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
  assert.equal(r.responses.removed, 2, '两个超期归档应删除');
  assert.ok(r.responses.bytes >= 1024);
  assert.equal(r.responses.skipped, 1, '非本模块产物应跳过');
  assert.equal(fs.existsSync(path.join(resp, archiveName(NOW - 1 * DAY_MS))), true, '窗内归档保留');
  assert.equal(fs.existsSync(path.join(resp, 'not-an-archive')), true, '无关目录不得被删');
  assert.equal(r.rotation.deleted, true);
  assert.equal(fs.existsSync(path.join(logs, 'requests.jsonl')), true);
  assert.equal(fs.readFileSync(path.join(logs, 'requests.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(logs, 'launchd.log'), 'utf8'), /old/, 'launchd.log 旧行清掉');
});

test('dryRun:只报数不动盘', t => {  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = path.join(root, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'requests.jsonl'), [line(OLD), line(FRESH)].join('\n') + '\n');
  const resp = path.join(logs, 'responses');
  fs.mkdirSync(path.join(resp, archiveName(NOW - 3 * DAY_MS)), { recursive: true });
  const r = sweepLogs({ directory: logs, retainDays: 2, now: () => NOW, dryRun: true });
  assert.equal(r.dry_run, true);
  assert.equal(r.requests.dropped, 1);
  assert.equal(fs.readFileSync(path.join(logs, 'requests.jsonl'), 'utf8').trim().split('\n').length, 2, 'dryRun 不得改文件');
  assert.equal(fs.existsSync(path.join(resp, archiveName(NOW - 3 * DAY_MS))), true, 'dryRun 不得删目录');
});

test('retainDays<=0 视为关闭:不碰任何文件', t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = path.join(root, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'requests.jsonl'), line(OLD) + '\n');
  const r = sweepLogs({ directory: logs, retainDays: 0, now: () => NOW });
  assert.equal(r.skipped, 'disabled');
  assert.equal(fs.readFileSync(path.join(logs, 'requests.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('目录不存在:跳过,不抛', () => {
  const r = sweepLogs({ directory: path.join(os.tmpdir(), 'mixr-nope-' + Date.now()), retainDays: 2, now: () => NOW });
  assert.equal(r.skipped, 'no_dir');
});

test('锁:并发时第二个实例跳过本轮;残留锁可被回收', t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = acquireLock(root, () => NOW);
  assert.equal(typeof first, 'function');
  assert.equal(acquireLock(root, () => NOW), null, '锁被持有则应拿不到');
  first();
  // 残留锁:持有者进程已死 + 超时 → 回收
  fs.writeFileSync(path.join(root, LOCK_NAME), JSON.stringify({ pid: 999999, at: NOW - 20 * 60 * 1000 }));
  const reclaimed = acquireLock(root, () => NOW);
  assert.equal(typeof reclaimed, 'function', '过期/死进程的残留锁应被回收');
  reclaimed();
});

test('ARCHIVE_ID 只认 13 位毫秒+32 位 hex;名字越界一律不匹配', () => {
  assert.equal(ARCHIVE_ID.test(archiveName(NOW)), true);
  assert.equal(ARCHIVE_ID.test(`${NOW}-${'A'.repeat(32)}`), false, '大写 hex 不匹配');
  assert.equal(ARCHIVE_ID.test(`${NOW}-short`), false);
  assert.equal(ARCHIVE_ID.test('responses'), false);
  assert.equal(ARCHIVE_ID.test(`${NOW}-${'a'.repeat(31)}`), false);
});

test('archiveOnly:只清 responses 归档,requests/.old/launchd 一律不动', t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = path.join(root, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  // 三份活跃产物都放「超期」内容:若 archiveOnly 生效,它们必须原样留下
  fs.writeFileSync(path.join(logs, 'requests.jsonl'), [line(OLD), line(FRESH)].join('\n') + '\n');
  fs.writeFileSync(path.join(logs, 'requests.jsonl.old'), line(OLD) + '\n');
  fs.writeFileSync(path.join(logs, 'launchd.log'), `${OLD} boot\n`);
  const resp = path.join(logs, 'responses');
  fs.mkdirSync(path.join(resp, archiveName(NOW - 3 * DAY_MS)), { recursive: true });
  fs.mkdirSync(path.join(resp, archiveName(NOW - 1 * DAY_MS)), { recursive: true });

  const r = sweepLogs({ directory: logs, retainDays: 2, now: () => NOW, archiveOnly: true });
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
  assert.equal(r.archive_only, true);
  assert.equal(r.requests, null, 'requests.jsonl 不在本次范围内');
  assert.equal(r.rotation, null, 'requests.jsonl.old 不在本次范围内');
  assert.equal(r.launchd, null, 'launchd.log 不在本次范围内');
  assert.equal(r.responses.removed, 1, '超期归档仍应删除');
  assert.equal(fs.existsSync(path.join(resp, archiveName(NOW - 3 * DAY_MS))), false);
  assert.equal(fs.existsSync(path.join(resp, archiveName(NOW - 1 * DAY_MS))), true);
  // 活跃产物逐字节校验:不算行数,直接比对内容,防止「静默重写但内容碰巧相同」
  assert.equal(fs.readFileSync(path.join(logs, 'requests.jsonl'), 'utf8'), [line(OLD), line(FRESH)].join('\n') + '\n', 'requests.jsonl 必须逐字节不动');
  assert.equal(fs.readFileSync(path.join(logs, 'requests.jsonl.old'), 'utf8'), line(OLD) + '\n', '.old 必须逐字节不动');
  assert.equal(fs.readFileSync(path.join(logs, 'launchd.log'), 'utf8'), `${OLD} boot\n`, 'launchd.log 必须逐字节不动');
});

test('acquireLock fail-closed:非 EEXIST 的建锁失败返回 null(不放行)', t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 目录不存在 → openSync 抛 ENOENT(非 EEXIST)——必须返回 null,而不是一个空 release
  const missing = path.join(root, 'nope');
  assert.equal(acquireLock(missing, () => NOW), null, '拿不到锁就必须跳过,不得放行并发清理');
});

