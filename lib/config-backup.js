'use strict';
// 客户端配置文件的读前备份。
//
// 谁在用它:mixrouter.js 里凡是**改写**客户端配置的地方,写之前都先调一次 backupFile,
// 让用户永远能从一堆 `<file>.bak-mixui-<时间戳>-<随机>` 里捡回被写坏的那份。
// 名字与保留规则同时被三处读:lib/backup/naming.js(从名字反推备份的是哪个文件)、
// lib/backup/inventory.js(按字典序推算下一份会顶掉谁)、以及 mixctl backups 的清点输出。
// 所以**模板字符串与保留池规则是契约,不是实现细节** —— 改这里要同步那三处。
//
// 保留池:同名前缀备份按**纯字典序**排序,删掉最前面 max(0, len - keep) 个。
// 字典序 = 时间序,只在时间戳段定长时成立,所以名字必须保住"定长前缀 YYYYMMDD-HHMMSS 在最前"。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 保留上限。= lib/backup/inventory.js 的 DEFAULT_KEEP(test/backup-inventory.test.js 断言两者同值)。
const DEFAULT_KEEP = 5;

// 备份文件名的模板。返回完整路径。
function backupNameFor(file, now = new Date(), rand = crypto.randomBytes(2).toString('hex')) {
  const z = n => String(n).padStart(2, '0');
  // 毫秒补到 3 位:-99 会被排在 -123 之后(字典序),补零才让"字典序=时间序"继续成立。
  // 原先是秒级,同一秒内两次备份会同名静默覆盖。
  return `${file}.bak-mixui-${now.getFullYear()}${z(now.getMonth() + 1)}${z(now.getDate())}` +
    `-${z(now.getHours())}${z(now.getMinutes())}${z(now.getSeconds())}` +
    `-${String(now.getMilliseconds()).padStart(3, '0')}-${rand}`;
}

// 备份一份文件,并把保留池收敛到 keep 份。文件不存在则什么都不做(没什么可备份的)。
// 返回备份路径,或 null(源文件不存在)。
function backupFile(file, opts = {}) {
  if (!fs.existsSync(file)) return null;
  const keep = Number.isInteger(opts.keep) ? opts.keep : DEFAULT_KEEP;
  const bak = opts.name === undefined ? backupNameFor(file) : opts.name;
  // COPYFILE_EXCL:撞名就让它抛,不做重试。名字已带毫秒+随机,撞车概率可忽略,这一道是
  // 最后防线;而 backupFile 的调用点外面没有 try/catch,重试或吞错会把"名字还不够唯一"
  // 这个信号藏起来——那正是本批要修的病症。
  fs.copyFileSync(file, bak, fs.constants.COPYFILE_EXCL);
  // 备份权限取源文件当时的 mode,再与 0600 取交:只收紧、不放松。
  // 不写成 `statSync(file).mode` 就收工——那是空操作:copyFileSync 本来就把 dst 设成
  // src 的 mode,再 chmod 成同一个值等于什么都没做(实测 644/600/400 三种源下
  // chmod 前后逐位相同)。
  // 不硬写 0600:backupFile 对 CLAUDE_SETTINGS 与 CODEX_CONFIG 两处生效(将来可能更多),
  // 硬写会把一个 0400 的源放宽成 0600,即"备份比源更松"——安全动机的改动不该让任何
  // 东西变松。`& 0o600` 的形状是单调收紧 min(src, 0600)。
  // 这里不套 catch:套上就等于"chmod 失败时回落到 copyFileSync 的平台行为",
  // 而摆脱对那个平台行为的依赖正是这一行的目的。
  fs.chmodSync(bak, fs.statSync(file).mode & 0o600);
  const dir = path.dirname(file); const base = path.basename(file);
  const olds = fs.readdirSync(dir).filter(f => f.startsWith(base + '.bak-mixui-')).sort();
  for (const f of olds.slice(0, Math.max(0, olds.length - keep))) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
  return bak;
}

module.exports = { DEFAULT_KEEP, backupNameFor, backupFile };
