'use strict';
// 原子写:同目录唯一临时文件 → fsync → rename 覆盖终名。
// 机制照搬 lib/zcode-config.js 的 writeConfig(那份已在生产里跑过),搬成共用模块,
// 让"同一个仓库里两种落盘做法并存"这件事收敛掉。
//
// 边界(别把"原子"读成"并发安全"):
//   保证   —— 终名要么是旧的完整内容,要么是新的完整内容;崩在 rename 之前,
//             终名原封不动,不会读到写了一半的文件。
//   不保证 —— 不丢更新。调用方只要是"读原文 → 改 → 整个覆盖"这种形状,
//             两个并发写者之间仍然是最后写者赢,与就地写没有区别。
//   不保证 —— 掉电后的持久性:rename 之后没有 fsync 目录。掉电可能让 rename
//             回退,那时终名是**旧的完整内容**,仍然不是坏文件。
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

// 毫秒 + 64 位随机。临时名必须唯一,理由见 writeFileAtomic 的注释。
const uniqueSuffix = () => `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;

// 为什么临时名要唯一,而不是 zcode-config 那种同一套写法里的固定 `${file}.tmp`:
//   1) 固定名下两个并发写者会撞同一路径,互相把对方的半成品 rename 出去;
//   2) 残留会让 openSync(tmp, 'wx') 直接 EEXIST 抛错——上一进程崩在 rename 之前
//      留下的临时文件,会把之后**每一次**写入都变成失败。
//      (系统里现存的 `..codex-global-state.json.tmp-*` 就是这类残留的实证。)
// 唯一名 + rename 本身是原子的,所以选"名字唯一",不做启动时扫残留:
// 残留退化成同目录里的垃圾文件,不会让任何一次写入失败。
function writeFileAtomic(file, text, { mode = 0o600 } = {}) {
  const tmp = `${file}.${uniqueSuffix()}.tmp`;
  try {
    // 0600 在 rename 之前就位。顺序不能反:先 rename 再 chmod 的话,
    // 替换瞬间终名上挂的是一个按 umask 建出来的 inode(本机 022 ⇒ 0644),
    // 而这些文件里有上游 API key。
    const fd = fs.openSync(tmp, 'wx', mode);
    try {
      // openSync 的 mode 会被 umask 掩掉。0o600 被掩只会更紧,但调用方传 0o644 之类
      // 时结果会随 umask 漂。显式 fchmod 让落盘 mode 与调用方要求逐位相等。
      try { fs.fchmodSync(fd, mode); } catch {}
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

function writeJsonAtomic(file, data, options = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(data, null, 2) + '\n', options);
}

module.exports = { writeFileAtomic, writeJsonAtomic, uniqueSuffix };
