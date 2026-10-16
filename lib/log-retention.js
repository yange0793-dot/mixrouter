'use strict';
// 日志保留:按天数清理运行期日志,默认 2 天。覆盖三类落盘产物——
//   1. logs/requests.jsonl      —— 请求审计(白名单字段)。**按行内 ts 逐行过滤**,只丢超期行。
//   2. logs/requests.jsonl.old  —— 5MB 轮转留下的一次性归档;同样是逐行过滤,滤空即删。
//   3. logs/responses/<id>/     —— 每次上游尝试的响应正文归档,整个目录按**名字里的时间戳**判龄。
//   4. logs/launchd.log         —— launchd 把 stdout/stderr 重定向到这里,按行首 ISO 时间戳过滤。
//
// 为什么"按行内 ts"而不是文件 mtime / 整体年龄:
//   这些文件都是**边写边清理**的活跃文件,一个几天没被写过的 requests.jsonl 里也可能躺着新行,
//   一个刚被追加过的文件里绝大多数行是旧的。mtime 判龄会把整个文件一起留下或一起删掉,两头都错。
//   responses 归档相反:一个目录就是一次尝试,写入即定型,用**目录名**里的毫秒级时间戳判龄最省事,
//   也不受"目录内文件被补写刷新 mtime"的影响。
//
// 三条边界,都是踩过的坑:
//   1. requests.jsonl / launchd.log 的写入方是**另一个进程**。requests.jsonl 走 appendFileSync
//      (每次开→写→关,无长驻 fd),所以"读→写临时→原子 rename"是安全的;rename 前再 stat 一次,
//      大小变了就重读,把这个窗口收窄到微秒级。launchd.log 不能 rename:launchd 在 spawn 时就把
//      它的写 fd(O_APPEND)dup 给了子进程,rename 会把那个 fd 飘到被丢弃的旧 inode 上,
//      之后服务端的 stdout 静默写进一个看不见的文件。所以 launchd.log 用**原地 ftruncate + 回写**。
//   2. 只动严格匹配本模块产物形态的目标:responses 目录名必须是 `^[0-9]{13}-[0-9a-f]{32}$`,
//      其余名字一律跳过;所有路径都限制在 logs 目录的直接子项,不跟随符号链接。
//   3. 清理必须可重入且能并发:定时器(服务内)与 `mixctl gc`(独立进程)可能同时跑,
//      用 logs/.retention.lock 串行化,抢不到锁就本轮跳过,绝不并发删同一批。
//
// 不做的事:不碰 providers/routes/slots/sessions 等业务文件,不碰 logs/ 之外的任何路径。
// require 零副作用:不建目录、不起定时器、不读盘。

const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('./atomic-write');

const DAY_MS = 24 * 3600 * 1000;
const DEFAULT_RETAIN_DAYS = 2;
// 归档目录名 = `${Date.now()}-${randomBytes(16).toString('hex')}`(见 lib/observability/response-archive.js),
// 即 13 位毫秒时间戳 + 32 位小写 hex。宽一个字符都可能误伤别的目录,这里按实际形态钉死。
const ARCHIVE_ID = /^[0-9]{13}-[0-9a-f]{32}$/;
// launchd.log 的行首时间戳:允许一个 `[tag] ` 前缀(如 `[uncaught] 2026-…`)。
// 锚到行首是为了不把某个正文里恰好出现的旧日期当成年份判据,从而误删一整行。
const HEAD_ISO = /^(?:\[[^\]]{0,40}\]\s*)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/;
const LOCK_NAME = '.retention.lock';
const LOCK_STALE_MS = 10 * 60 * 1000;

const positiveInt = (value, fallback, min = 0) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min ? n : fallback;
};

// JSON 行取 ts 字段;解析不了(半行、非 JSON)返回 null,调用方按"保留"处理——绝不用坏行当删据
function jsonLineAge(line) {
  let obj;
  try { obj = JSON.parse(line); } catch { return null; }
  const t = Date.parse(obj && obj.ts);
  return Number.isFinite(t) ? t : null;
}

function textLineAge(line) {
  const m = HEAD_ISO.exec(line);
  if (!m) return null;
  const t = Date.parse(m[1]);
  return Number.isFinite(t) ? t : null;
}

const statOrNull = file => { try { return fs.lstatSync(file); } catch { return null; } };

// 读全文 → 保留 ts 在窗内的行 → 返回 {text, kept, dropped}。
// 空行(含结尾换行切出的空串)一律丢弃,重建时统一补一个结尾换行。
function filterTextByAge(file, cutoff, ageOfLine) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const kept = [];
  let dropped = 0;
  for (const line of raw.split('\n')) {
    if (line === '') continue;
    const ts = ageOfLine(line);
    if (ts !== null && ts < cutoff) { dropped++; continue; }
    kept.push(line);
  }
  return { text: kept.length ? kept.join('\n') + '\n' : '', kept: kept.length, dropped };
}

// 活跃文件(requests.jsonl 及其 .old)的清理:原子替换,不丢并发追加。
// read→filter 前后各 stat 一次,大小不一致说明期间有人写了新行,重读;重试用尽就本轮跳过。
function rewriteFileByAge(file, cutoff, ageOfLine, { deleteWhenEmpty = false, dryRun = false } = {}) {
  const stat = statOrNull(file);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return { present: false };
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = statOrNull(file);
    if (!before) return { present: false };
    const filtered = filterTextByAge(file, cutoff, ageOfLine);
    if (!filtered) return { present: false };
    if (filtered.dropped === 0) return { kept: filtered.kept, dropped: 0, rewritten: false };
    const after = statOrNull(file);
    if (!after) return { present: false };
    if (before.size !== after.size) continue;   // 边读边写,重来
    if (dryRun) return { kept: filtered.kept, dropped: filtered.dropped, rewritten: false, wouldRemove: filtered.kept === 0 && deleteWhenEmpty };
    if (filtered.kept === 0 && deleteWhenEmpty) {
      try { fs.unlinkSync(file); } catch { return { kept: 0, dropped: filtered.dropped, rewritten: false, error: 'unlink' }; }
      return { kept: 0, dropped: filtered.dropped, rewritten: true, deleted: true };
    }
    // 即使是空内容也落一个空文件(而非删除):活跃路径必须始终存在,否则并发追加会写进一个已删 inode。
    // mode 跟随原文件,避免把 0600 换成 umask 默认值。
    try {
      writeFileAtomic(file, filtered.text, { mode: before.mode & 0o777 });
    } catch { return { kept: filtered.kept, dropped: filtered.dropped, rewritten: false, error: 'write' }; }
    return { kept: filtered.kept, dropped: filtered.dropped, rewritten: true };
  }
  return { kept: null, dropped: 0, rewritten: false, error: 'busy' };
}

// launchd.log 专用:原地 ftruncate + 回写。保留 inode,不把继承去的 O_APPEND fd 飘走(见文件头)。
function truncateFileByAge(file, cutoff, ageOfLine, { dryRun = false } = {}) {
  const stat = statOrNull(file);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return { present: false };
  const filtered = filterTextByAge(file, cutoff, ageOfLine);
  if (!filtered) return { present: false };
  if (filtered.dropped === 0) return { kept: filtered.kept, dropped: 0, rewritten: false };
  if (dryRun) return { kept: filtered.kept, dropped: filtered.dropped, rewritten: false };
  let fd = null;
  try {
    fd = fs.openSync(file, 'r+');
    fs.ftruncateSync(fd, 0);
    if (filtered.text) {
      const buf = Buffer.from(filtered.text);
      fs.writeSync(fd, buf, 0, buf.length, 0);
    }
    fs.fsyncSync(fd);
  } catch { return { kept: filtered.kept, dropped: filtered.dropped, rewritten: false, error: 'truncate' }; }
  finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
  return { kept: filtered.kept, dropped: filtered.dropped, rewritten: true };
}

function dirBytes(dir) {
  let total = 0;
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    const st = statOrNull(path.join(dir, name));
    if (st && st.isFile()) total += st.size;
  }
  return total;
}

// 一次性清理入口。可被服务内定时器与 `mixctl gc` 同时调用,靠锁串行。
// 返回结构化摘要(供 CLI 打印与测试断言);任何单个目标的失败都只记进 errors,不抛。
function sweepLogs(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const retainDays = positiveInt(options.retainDays, DEFAULT_RETAIN_DAYS, 0);
  const dryRun = options.dryRun === true;
  const useLock = options.lock !== false;
  // archiveOnly:只清 responses 归档目录。归档目录「写完即定型」(整个目录按名里时间戳判龄,不追加),
  // 不像 requests.jsonl / launchd.log 那样被另一个进程边写边清理——后两者的
  // stat→rename / read→ftruncate 都存在 TOCTOU,清理者与外部的锁挡不住生产者。
  // 拿不准生产者是否恰好在写时,用这个模式先清掉大头,不冒丢新行的风险。
  const archiveOnly = options.archiveOnly === true;
  const directory = path.resolve(String(options.directory || path.join(process.env.MIXR_DATA_DIR || process.cwd(), 'logs')));
  const requestFile = options.requestFile || path.join(directory, 'requests.jsonl');
  const rotationFile = options.rotationFile || path.join(directory, 'requests.jsonl.old');
  const launchdFile = options.launchdFile || path.join(directory, 'launchd.log');
  const archiveDir = options.archiveDir || path.join(directory, 'responses');

  const startedAt = now();
  // 每轮最多删这么多个归档目录:一次 3GB 级积压(两万多个目录)会让单次 rmSync 循环运行十几秒,
  // 把服务进程的事件循环整个占住——而主会话的请求正走在这个进程上。默认限额把单次卡顿压到 1s 级;
  // 积压通过"起跑追赶"在后续几轮里清完,不牺牲正确性。设 0 = 不限(CLI 一次性任务可放开)。
  const archiveLimit = Number.isSafeInteger(options.maxRemovalsPerSweep) && options.maxRemovalsPerSweep >= 0
    ? options.maxRemovalsPerSweep : 2000;
  const result = { directory, retain_days: retainDays, cutoff: new Date(startedAt - retainDays * DAY_MS).toISOString(),
    dry_run: dryRun, archive_only: archiveOnly, requests: null, rotation: null, launchd: null, responses: null, errors: [] };
  if (retainDays <= 0) { result.skipped = 'disabled'; return result; }
  const dirStat = statOrNull(directory);
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) { result.skipped = 'no_dir'; return result; }
  const cutoff = startedAt - retainDays * DAY_MS;

  let releaseLock = () => {};
  if (useLock && !dryRun) {
    releaseLock = acquireLock(directory, now);
    if (!releaseLock) { result.skipped = 'locked'; return result; }
  }
  try {
    const guard = (name, fn) => { try { result[name] = fn(); } catch (e) { result.errors.push(`${name}:${e.code || e.message}`); } };
    guard('requests', () => archiveOnly ? null : rewriteFileByAge(requestFile, cutoff, jsonLineAge, { dryRun }));
    guard('rotation', () => archiveOnly ? null : rewriteFileByAge(rotationFile, cutoff, jsonLineAge, { dryRun, deleteWhenEmpty: true }));
    guard('launchd', () => archiveOnly ? null : truncateFileByAge(launchdFile, cutoff, textLineAge, { dryRun }));
    guard('responses', () => sweepArchive(archiveDir, cutoff, dryRun, archiveLimit));
  } finally { releaseLock(); }
  return result;
}

function sweepArchive(dir, cutoff, dryRun, limit = 0) {
  const dirStat = statOrNull(dir);
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return { present: false };
  let names;
  try { names = fs.readdirSync(dir); } catch { return { present: false }; }
  let removed = 0, bytes = 0, skipped = 0, truncated = false;
  for (const name of names) {
    if (!ARCHIVE_ID.test(name)) { skipped++; continue; }        // 非本模块产物:一律不碰
    const st = statOrNull(path.join(dir, name));
    if (!st || !st.isDirectory() || st.isSymbolicLink()) { skipped++; continue; }
    if (Number(name.slice(0, 13)) >= cutoff) continue;          // 名字里的毫秒时间戳在窗内,留
    const full = path.join(dir, name);
    const size = dirBytes(full);
    if (!dryRun) {
      try { fs.rmSync(full, { recursive: true, force: true }); }
      catch { return { removed, bytes, skipped, error: 'rm' }; }
    }
    removed++; bytes += size;
    if (limit && removed >= limit) { truncated = true; break; } // 单轮限额,剩下的下一轮继续
  }
  return { removed, bytes, skipped, truncated };
}

// 抢锁:wx 建锁文件并写 pid+时间;已存在且未过期 → 返回 null(本轮跳过)。
// 过期(>10min)或持有者进程已死 → 视为残留锁,删除后重试一次。
// 非 EEXIST 的建锁失败(权限/IO/EACCES 等)一律 fail-closed 返回 null,绝不返回「空 release」
// 放行——那等于在没拿到锁的情况下并发清理,正是要防的事。宁可本轮跳过,不赌。
function acquireLock(directory, now) {
  const file = path.join(directory, LOCK_NAME);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now() })); } finally { fs.closeSync(fd); }
      return () => { try { fs.unlinkSync(file); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') return null;   // fail-closed:拿不到锁就不清,不放行
      const st = statOrNull(file);
      const held = readLock(file);
      const stale = !st || (now() - (held.at || 0) > LOCK_STALE_MS) || (held.pid && !alive(held.pid));
      if (!stale || attempt === 1) return null;
      try { fs.unlinkSync(file); } catch {}
    }
  }
  return null;
}

function readLock(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

module.exports = {
  sweepLogs, filterTextByAge, rewriteFileByAge, truncateFileByAge, acquireLock,
  jsonLineAge, textLineAge,
  DEFAULT_RETAIN_DAYS, DAY_MS, ARCHIVE_ID, LOCK_NAME, LOCK_STALE_MS,
};
