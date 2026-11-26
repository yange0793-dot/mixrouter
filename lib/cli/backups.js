'use strict';
const path = require('node:path');
const { compareWithLive } = require('../backup/compare');
const { backupTargets } = require('../backup/targets');
const { baseFromBackupName } = require('../backup/naming');
const backupView = require('./backup-view');
const { BACKUPS_USAGE } = require('./usage');

const BACKUPS_KEEP = backupView.BACKUPS_KEEP;  // = mixrouter.js BACKUP_KEEP(lib/config-backup.js 的 DEFAULT_KEEP)
const BACKUPS_MAX_BYTES = 512 * 1024;         // 差异预览的读回上限
// 用法串在 lib/cli/usage.js(与 EXPLAIN_USAGE、顶层总览同处维护;顶层那段必须收录这一段)
const backupsError = (code, message) => Object.assign(new Error(message), { code });


// --diff:与**一份指定备份**做差异预览。位置参数就是备份名(基名,或一个带路径的完整路径)。
// 现役文件默认由备份名推导,推不出来就报错;要覆盖用 `--file <现役路径>` 显式给。
// 重复给选项一律报错:静默取最后一个会让 `--file a --file b` 这种明显写错的调用看起来成功了。
function parseBackupsArgs(args) {
  const opts = { json: false, diff: false, base: null, file: null };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') {
      if (opts.json) throw backupsError('invalid_arguments', '--json 不能重复');
      opts.json = true;
    } else if (arg === '--diff') {
      if (opts.diff) throw backupsError('invalid_arguments', '--diff 不能重复');
      opts.diff = true;
    } else if (arg === '--file') {
      if (opts.file !== null) throw backupsError('invalid_arguments', '--file 不能重复');
      const value = args[++i];
      if (!value || value.startsWith('--')) throw backupsError('invalid_arguments', '--file 缺少值');
      opts.file = value;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg.startsWith('-')) {
      throw backupsError('invalid_arguments', `无法识别的 backups 选项: ${arg};仅支持 --json / --diff / --file / --help`);
    } else if (opts.base === null) {
      opts.base = arg;
    } else {
      throw backupsError('invalid_arguments', `只接受一个文件名前缀,多给了: ${arg}`);
    }
  }
  if (opts.diff && !opts.base) {
    throw backupsError('invalid_arguments', '--diff 必须指定要预览的备份:给出它的备份名,例如 mixctl backups --diff settings.json.bak-mixui-20260601-120000-000-abcd');
  }
  // --file 只在 --diff 下有意义:清点按目标表走,没有"指定现役文件"这回事。
  if (opts.file !== null && !opts.diff) {
    throw backupsError('invalid_arguments', '--file 只在 --diff 下有意义');
  }
  return opts;
}

async function backupsCmd(args, context) {
  const opts = parseBackupsArgs(args);
  if (opts.help) return console.log(BACKUPS_USAGE);
  // --diff 走另一条路:它要的是**一份指定的备份**,不是"某个前缀下的所有备份池"。
  const targets = backupTargets(context);
  if (opts.diff) return diffCmd(opts, targets);
  const locations = targets.filter(loc => backupView.matchesBase(loc, opts.base));
  if (!locations.length) throw backupsError('invalid_arguments', `没有配置匹配前缀 ${JSON.stringify(opts.base)} 的备份池(可用:${targets.map(l => path.basename(l.file)).join(' / ')})`);
  const scanned = locations.map(loc => backupView.scanLocation(loc, BACKUPS_KEEP));
  return { ok: true, keep: BACKUPS_KEEP, dirs: scanned, diff: null };
}

// ---- --diff:预览**一份指定备份**与它现役文件的差异
// 现役文件是**推**出来的:用户给的是一个备份名,而 compareWithLive 要两个路径。推导过程逐条:
//   1. 备份名 -> base,用 naming.js 的 baseFromBackupName(推不出返回 null)。推不出就报错,
//      **不许猜一个来比** —— 猜错的那个文件与备份毫无关系,而预览会照常给出一份"差异报告",
//      看着专业、结论是错的(这条与 compare.js 内部 mismatched-base 那条 note 同一精神)。
//   2. base -> 受管目标(目标表里 basename 等于 base 的那一条)。命中 0 条或 >1 条都报错:
//      0 条说明这个备份不属于任何受管文件;>1 条说明 base 有歧义,拿哪条都不确定。
//   3. 现役文件 = 该目标的 file。**它是推出来的,结果里带 fileInferred:true**,不静静替用户猜。
//      要覆盖就显式给 --file <现役路径>,此时 fileInferred 为 false。
// 备份路径:参数带路径分隔符就当路径用(备份可能不在原位);只给基名就按"与现役文件同目录"
// 去拼 —— 那是 backupFile 唯一会写备份的地方。
//
// 关于 secrets(已知值层):这条命令**不读 providers.json、也不经 _state.store**,所以手上没有
// 渠道密钥清单,脱敏只有 compare.js 的**形状层**在起作用。这一点写进结果里(redaction.secrets),
// 不当作"已经完整脱敏"报出去 —— 自定义格式的密钥形状判据认不出来,那正是已知值层要补的洞。
// 为了补这个洞去读 providers.json(混着明文 api_key)等于把明文密钥穿过一个面向控制台的命令,
// 不做。
function diffCmd(opts, targets) {
  const arg = opts.base;
  const givenPath = typeof arg === 'string' && arg.includes(path.sep);
  const backupPath = givenPath ? path.resolve(arg) : null;
  const backupName = path.basename(arg);
  const base = baseFromBackupName(backupName);
  if (!base) {
    throw backupsError('undecidable_base', `从 ${JSON.stringify(backupName)} 推不出它备份的是哪个文件(名字里没有 ${'.bak-mixui-'} 段);--diff 不接受猜一个来比。请给出完整的备份名,或先用 mixctl backups 看清单`);
  }
  const live = opts.file ? path.resolve(opts.file) : null;
  const inferred = !live;
  // 按 base 找出这条备份属于哪个受管文件。**无论现役文件是不是显式给的都要做这一步** ——
  // 只给基名(不带路径)的备份要有个目录去拼路径,而那个目录就是受管文件的目录。
  const hits = targets.filter(loc => path.basename(loc.file) === base);
  let target = hits.length === 1 ? hits[0] : null;
  let file = live;
  if (file === null) {
    if (!target) {
      throw backupsError('undecidable_target', hits.length
        ? `备份名推出的 ${base} 同时对应多个受管文件(${hits.map(h => h.file).join(' / ')}),拿哪条都不确定;用 --file <现役路径> 指明`
        : `备份名推出的 ${base} 不是任何受管配置(受管的是 ${targets.map(l => path.basename(l.file)).join(' / ')});用 --file <现役路径> 指明`);
    }
    file = target.file;
  }
  // 备份路径:带路径就当路径用(备份可能不在原位);只给基名就得有个目录来拼。
  // 目录优先取受管的那个;base 不在受管表里时(用户配了 --file 指一个自定义文件),
  // 退到现役文件的目录 —— backupFile 只会把备份写在活文件同目录,这是它唯一的行为。
  let resolvedBackup = backupPath;
  if (!resolvedBackup) {
    const dir = target ? target.dir : path.dirname(file);
    resolvedBackup = path.join(dir, backupName);
  }
  let result;
  try {
    result = compareWithLive({ file, backupPath: resolvedBackup, maxBytes: BACKUPS_MAX_BYTES });
  } catch (e) {
    throw backupsError(e.code || 'compare_failed', e.message);
  }
  return {
    ok: true, keep: BACKUPS_KEEP, dirs: [],
    diff: {
      backup: backupName, backupPath: resolvedBackup,
      file, fileInferred: inferred,
      // 推出来的现役文件必须自报来源,别让调用方以为它是显式给的。
      fileSource: inferred ? `由备份名推出(base=${base}),未经用户确认` : '用户以 --file 显式指定',
      targetId: target ? target.id : null,
      // 已知值层缺席这件事要在结果里说清楚(见 diffCmd 文件头),不假装已完整脱敏。
      redaction: { ...result.redaction, secrets: 'unavailable', note: '本次未提供已知密钥清单,仅形状层生效;自定义格式的密钥可能不被盖住' },
      result,
    },
  };
}

async function runBackupsCmd(args, context) {
  const json = args.includes('--json');
  try {
    const result = await backupsCmd(args, context);
    if (result === undefined) return;             // --help 已经自己打印过用法
    if (json) console.log(JSON.stringify(result, null, 2)); else backupView.printBackups(result);
  } catch (e) {
    if (json) console.log(JSON.stringify({ ok: false, error: { code: e.code || 'backups_failed', message: e.message } }, null, 2));
    else { console.log(`清点失败 [${e.code || 'backups_failed'}]: ${e.message}`); console.log(BACKUPS_USAGE); }
    process.exitCode = 1;
  }
}

module.exports = { runBackupsCmd };
