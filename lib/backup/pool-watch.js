'use strict';
// 备份池的**写前**预警:在 backupFile 真的删掉某一份之前,把"这一份会被顶掉"说出来。
//
// 为什么要有它(而不是复用现有两个只读口):`mixctl backups` 与 `GET /api/backups`
// 都只在**被读到时**才用 computeRetention 推算"下一份会删谁"——那是拉取模型,用户得先
// 想起来去看。生成备份的那条路径(lib/config-backup.js 的 backupFile)此前什么也不说:
// 超过保留上限时,最老的一份在 copyFileSync 之后被 unlinkSync 静默删掉,用户在删除
// **发生之后**才可能发现。本模块补的就是这个缺口:把删除**提前**告知。
//
// 与 inventory.computeRetention 的关系:规则只有一条真值,在 backupFile 里那三行
// (startsWith 捞池 -> 默认 .sort() 字典序 -> 删前 max(0, len - keep) 个)。
// 本模块**不重写**那条规则,只做两件事:①用 backupPrefix 捞池(与 backupFile 同源);
// ②把即将写入的新名字按同一套字典序排一遍,得出与 backupFile 将要做出的删除**同一个集合**。
// 排序必须与 backupFile 一致(字符串默认序),否则报出来的删除集合会与实际发生的不同
// ——那是最坏的一种报告:看着更专业,结论是错的。
//
// 名字模板与保留规则是**三处共读的契约**(见 lib/config-backup.js 文件头),
// 本模块只读不写那个契约。

const fs = require('node:fs');
const path = require('node:path');
const { backupPrefix } = require('./naming');

// 与 backupFile 同一个默认上限。不从 config-backup.js require 是为了不引入反向依赖:
// config-backup.js 在 lib/ 顶层(被 mixrouter.js 直接 require),而本模块在 lib/backup/,
// 两者互相 require 会成环。数值由 test/backup-pool-watch.test.js 断言与 DEFAULT_KEEP 同值。
const DEFAULT_KEEP = 5;

// 捞保留池。逐字照抄 backupFile 的过滤条件:`startsWith(base + '.bak-mixui-')`。
// **不做任何校验**(不查时间戳是否合法、不查是不是常规文件)——这是刻意的:
// backupFile 的删除集合就建立在这个粗糙的 startsWith 上,一个顶着前缀的目录或乱名
// 同样占池位、同样会被删。这里"顺手修好"就会算出一个与实际删除不同的集合。
function poolOf(dir, base) {
  const prefix = backupPrefix(base);           // base 非法时在这里抛,与 backupFile 同源
  return fs.readdirSync(dir).filter(f => f.startsWith(prefix)).sort();
}

// 推算"这次 backupFile 会删掉谁"。**纯函数**,不碰盘。
//   dir      备份所在目录(backupFile 恒把备份写在活文件同目录,见其注释)
//   base     活文件名(basename)
//   newName  这一次将要写入的备份名(basename)。undefined 表示"只报现状",不预演新名字。
//   keep     保留上限
// 返回 { keep, poolSize, wouldDelete, overage, rule, basis }
//
// 与 inventory.computeRetention 的差别:那个函数回答"下一份备份会删谁"(给清点用),
// 本函数回答"**这一次**会删谁",所以接受具体的新名字而不是假设它排最后。时钟倒走
// (盘上存在未来时间戳的名字)时,新名字未必排最后,传具体名字才不怕这一条。
function planDeletion({ dir, base, newName, keep = DEFAULT_KEEP } = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError(`planDeletion: dir 必须是非空字符串,实得 ${JSON.stringify(dir)}`);
  if (typeof base !== 'string' || !base) throw new TypeError(`planDeletion: base 必须是非空字符串,实得 ${JSON.stringify(base)}`);
  if (!Number.isInteger(keep) || keep < 0) throw new RangeError(`planDeletion: keep 必须是非负整数,实得 ${JSON.stringify(keep)}`);
  if (newName !== undefined && (typeof newName !== 'string' || !newName)) {
    throw new TypeError(`planDeletion: newName 若要给就必须是非空字符串,实得 ${JSON.stringify(newName)}`);
  }

  const pool = poolOf(dir, base);
  const projected = newName === undefined
    ? pool                                     // 不预演:现状即结果
    : pool.concat([newName]).sort();           // 与 backupFile 同一套默认排序
  const wouldDelete = projected.slice(0, Math.max(0, projected.length - keep));
  return {
    keep,
    poolSize: pool.length,
    wouldDelete,
    // 新名字自己在删除集合里 = 保留上限为 0 一类的退化情形,要说出来
    deletesTheNewOne: newName !== undefined && wouldDelete.includes(newName),
    rule: 'backupFile 原规则:startsWith 捞池 -> .sort() 字典序 -> 删前 max(0, len - keep) 个',
    basis: newName === undefined ? '现状' : '预演(含本次将写入的新名字)',
  };
}

// 写前预警。**永不抛**:预警的失败绝不能挡住备份本身,更不能挡住后面的配置写入。
// 所以这里吞掉一切异常(目录不存在、权限不足、名字非法……)返回 { ok:false }。
//   onWarn 收到一句人话,调用方决定往哪儿送(控制台 / 日志 / 响应体)。
// 返回 { ok, warned, plan } —— ok:false 表示"没能算出预警",不是"没有要删的"。
function warnBeforeBackup({ dir, base, newName, keep = DEFAULT_KEEP, onWarn } = {}) {
  try {
    const plan = planDeletion({ dir, base, newName, keep });
    if (plan.wouldDelete.length === 0) return { ok: true, warned: false, plan };
    if (typeof onWarn === 'function') {
      const who = plan.wouldDelete.map(n => n).join('、');
      const tail = plan.deletesTheNewOne
        ? `注意本次要写入的那一份也在其中(keep=${keep} 太小),它写完就会被删。`
        : `若要留下它,现在把它另存到别的目录。`;
      onWarn(`[backup] 保留池已满(${plan.poolSize}/${keep}):本次备份将顶掉 ${plan.wouldDelete.length} 份 —— ${who}。${tail}`);
    }
    return { ok: true, warned: true, plan };
  } catch (e) {
    return { ok: false, warned: false, error: e };
  }
}

module.exports = { DEFAULT_KEEP, poolOf, planDeletion, warnBeforeBackup };
