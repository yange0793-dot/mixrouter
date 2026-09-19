'use strict';
// 原子写的回归。全部在 mkdtemp 出来的临时目录里做,不碰任何真实配置。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeFileAtomic, writeJsonAtomic } = require('../lib/atomic-write');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mixr-atomic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 用一次性的 fs 补丁把"写入中途断掉"造出来。补丁打在 fs 单例上,
// 被测模块 require 到的是同一个对象,所以能真的影响它。
// 替换函数需要调用原实现时,先在替换函数外面把原函数抓下来。
async function patching(name, install, body) {
  const real = fs[name];
  fs[name] = install(real);
  try { return await body(); } finally { fs[name] = real; }
}

const tmpFiles = dir => fs.readdirSync(dir).filter(f => f.endsWith('.tmp'));

test('原子写:写盘失败时终名保持旧的完整内容,异常冒泡,临时文件清干净', async t => {
  const dir = fixture(t);
  const file = path.join(dir, 'providers.json');
  fs.writeFileSync(file, 'OLD');

  const caught = await patching('fsyncSync', () => () => {
    throw Object.assign(new Error('boom'), { code: 'EIO' });
  }, () => {
    try { writeFileAtomic(file, 'NEW'); return null; } catch (e) { return e; }
  });

  assert.equal(caught?.code, 'EIO', '写失败必须冒泡,不能吞掉当成功');
  assert.equal(fs.readFileSync(file, 'utf8'), 'OLD', '终名必须还是旧的完整内容,不能是半成品');
  assert.deepEqual(tmpFiles(dir), [], '临时文件必须被清掉');
});

test('原子写:rename 那一刻临时文件已经是 0600,替换瞬间没有宽权限窗口', async t => {
  const dir = fixture(t);
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, 'OLD');

  const prevUmask = process.umask(0o077); // 故意放宽到 077:若靠 umask 兜底,这里会露 0600 以外的东西
  let modeAtRename = null;
  try {
    await patching('renameSync', real => (from, to) => {
      if (to === file) modeAtRename = fs.statSync(from).mode & 0o777;
      return real(from, to);
    }, () => writeFileAtomic(file, 'NEW'));
  } finally { process.umask(prevUmask); }

  assert.equal(modeAtRename, 0o600, 'chmod 必须在 rename 之前就位,否则替换瞬间是 umask 决定的权限');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, '终名权限');
});

test('原子写:rename 之后终名内容整体可见,不会出现新旧内容混在一起', async t => {
  const dir = fixture(t);
  const file = path.join(dir, 'routes.json');
  const old = JSON.stringify({ version: 1, big: 'x'.repeat(200000) }, null, 2) + '\n';
  const next = JSON.stringify({ version: 2, big: 'y'.repeat(200000) }, null, 2) + '\n';
  fs.writeFileSync(file, old);

  const observed = [];
  const prevUmask = process.umask(0o077);
  try {
    await patching('renameSync', real => (from, to) => {
      if (to === file) observed.push(fs.readFileSync(to, 'utf8'));
      return real(from, to);
    }, () => writeFileAtomic(file, next));
  } finally { process.umask(prevUmask); }

  // rename 之前读到的那一份,必须是**完整**的旧内容或**完整**的新内容。
  // 就地写(O_TRUNC)在这一刻会读到被截断/写了一半的缓冲区,两种都不等于这两个值。
  assert.ok(observed.length > 0, '必须真的捕获到 rename');
  for (const seen of observed) {
    assert.ok(seen === old || seen === next, '替换瞬间读到的东西必须是完整的旧值或完整的新值');
  }
  assert.equal(fs.readFileSync(file, 'utf8'), next, '终名是新值');
});

test('原子写:临时名唯一,两次并发写的临时文件互不覆盖', async t => {
  const dir = fixture(t);
  const file = path.join(dir, 'slots.json');
  const seen = [];
  await patching('openSync', real => (p, ...rest) => {
    if (String(p).endsWith('.tmp')) seen.push(path.basename(p));
    return real(p, ...rest);
  }, async () => {
    await Promise.all([
      writeJsonAtomic(file, { who: 'a' }),
      writeJsonAtomic(file, { who: 'b' }),
    ]);
  });
  assert.equal(seen.length, 2, '两次写应该各开一个临时文件');
  assert.notEqual(seen[0], seen[1], '临时名必须唯一,固定名会让并发写者撞在同一路径上');
});

test('原子写:残留的临时文件不会让后续写入失败(唯一名而非固定名)', async t => {
  const dir = fixture(t);
  const file = path.join(dir, 'providers.json');
  fs.writeFileSync(file, 'OLD');
  // 模拟上一次崩溃留下的残留:`openSync(..., "wx")` 在固定名下会直接 EEXIST。
  fs.writeFileSync(`${file}.tmp`, 'leftover from a crashed writer');

  assert.doesNotThrow(() => writeFileAtomic(file, 'NEW'), '残留不能把之后的每一次写入都变成失败');
  assert.equal(fs.readFileSync(file, 'utf8'), 'NEW');
  assert.equal(fs.readFileSync(`${file}.tmp`, 'utf8'), 'leftover from a crashed writer', '不认识的残留不许动');
});

test('writeJsonAtomic:建目录、缩进 2 空格的 JSON、结尾换行', async t => {
  const dir = fixture(t);
  const file = path.join(dir, 'nested', 'deeper', 'data.json');
  writeJsonAtomic(file, { b: 1, a: [1, 2] });
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ b: 1, a: [1, 2] }, null, 2) + '\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, '默认 0600');
});
