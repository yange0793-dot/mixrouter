# 升级与回退

这份文档讲的是**换代码版本**这件事。把它和"改配置"分开看:改配置是控制台里的事,换版本是
文件系统与进程的事。

**先说清三件现在没有的东西**,免得按想象操作:

1. **没有自动回退保护。** 升级/回退都由人手动执行。
2. **当前持久格式没有"拒绝读取"的版本闸门。** `providers.json` / `routes.json` / `slots.json` /
   `sessions.json` 里虽然写着一个 `version` 字段,但**读取侧只做形状归一化,不校验它**
   (`mixrouter.js` 的 `loadStore` 直接取 `raw.claude` / `raw.codex`;`lib/routing/slots.js` 的
   `normalizeSlotsFile` 只取 `raw.claude` / `raw.codex`;`lib/routing/sessions.js` 只取
   `raw.bindings`)。也就是说,**没有任何自动机制能阻止用旧版去读新版写出的数据**。
   回退前必须人工核对配置兼容性。
3. **没有自动更新,没有签名/公证,没有 Windows/Linux 安装制品。** macOS 外壳的源码随包提供,
   要自行用 CommandLineTools 构建。

---

## 1. 三条路径:开发副本 / 发布目录 / 数据目录

这三者的**唯一定义**在 `lib/paths.js`,不要自己拼路径(它的文件头记了"同一路径规则存两份,
失败模式不是当场出错,是**很久以后在别处出错**"这条教训)。

| 概念 | 默认值 | 谁可写 |
| --- | --- | --- |
| 开发副本 `devRoot` | 代码目录本身,可用 `MIXR_DEV_ROOT` 覆盖 | 可写、可改、随便跑测试 |
| 安装根 `installRoot` | `~/.local/share/mixrouter`(`MIXR_INSTALL_PREFIX` 可覆盖) | — |
| 发布目录 `releaseRoot/<版本>-<源码修订前8位>` | `<安装根>/releases/…` | 装好之后**不再改写** |
| 当前版本指针 `currentRelease` | `<安装根>/releases/current` | 符号链接,`ln -sfn` 切换 |
| **运行数据目录** | 现状 = `MIXR_DATA_DIR` 或代码目录;新安装建议 `<安装根>/data` | 这台机器上**唯一**的用户状态 |
| 备份目录 `backupRoot` | `<安装根>/backups` | 含明文 Key,不进 git、不进发布物 |

**现状是三者合一**(代码目录就是数据目录,LaunchAgent 也指着它)。后果不是"看着乱":

- 代码与数据同目录 ⇒ 切版本时会连数据一起换掉,或者两个进程同时写同一份 `providers.json`。
  对 `providers.json` 的写入是**整份原子替换**,两个写者 = 后写的赢,先写的那份配置无声消失。
- 发布目录可改 ⇒ "这个进程到底加载了哪个修订"只能靠 mtime 猜;而 `code_revision` 的整套核对
  前提正是"同一份修订的字节不再变"。
- 数据目录跟着代码走 ⇒ 回退旧版本代码时找不到用户数据,只能靠人记住路径。

把数据目录**固定下来**就是给 LaunchAgent 显式设一次 `MIXR_DATA_DIR=<固定目录>`,之后
`runtimeDataDir` 与建议的 `fixedDataDir` 指向同一处。**升级换的是 `releases/` 下的目录,数据不动。**

> 迁移点(如实记录):`server.log` 目前在**代码目录**下(`launchd-run.sh` 与 `mixctl` 都按代码目录
> 拼),而 `requests.jsonl` 与 `responses/` 在**数据目录**下。`.run/mixrouter.pid` 也在代码目录里,
> 靠"两边都在仓库根"这一条巧合对齐。安装脚本按 `lib/paths.js` 的 `runDir(dir)` 把 pid 放进
> **发布目录**下的 `.run/`。

---

## 2. 安装(干净环境)

```bash
scripts/install-macos.sh                 # --dry-run 是默认行为:只显示计划,不写任何文件
scripts/install-macos.sh --apply --yes   # 真正写入
```

可用选项(`scripts/install-macos.sh --help` 是同一份):

| 选项 | 说明 |
| --- | --- |
| `--dry-run` / `--apply` | 干跑(默认)/ 真写 |
| `--yes` | 非交互确认;`--apply` 时**必需**(stdin 不是终端时不能靠在屏幕上等一个回答) |
| `--prefix DIR` | 安装根,默认 `$HOME/.local/share/mixrouter` |
| `--release NAME` | 发布目录名,默认 `<package.json 版本>-<源码修订前 8 位>` |
| `--source DIR` | 源码来源,默认本脚本所在仓库 |
| `--port N` / `--ui-port N` | 代理 / 控制台端口,默认 8787 / 8788 |

脚本**先显示、再执行**:它把「目标目录 / 服务配置差异 / 备份位置」摆出来给你看,然后才动手。
执行前的检查会在这些情况下**明确失败**(不是警告):

- 找不到 node,或 node 版本低于 `package.json` 的 `engines.node`;
- 发布目录 / 数据目录 / 备份目录最近的已存在祖先**不可写**;
- 代理口或控制台口**被占用**(`lsof` → `nc` → node 试绑,逐级兜底);
- `--apply` 但没有 `--yes`,且 stdin 不是终端。

**重复运行不覆盖用户配置**:

- 发布目录已存在且内容与源码一致 → 跳过复制,不覆盖任何文件;
- 已存在且**内容不同** → 拒绝,并提示换一个 `--release` 名(或在确认旧目录无用后人工删除它);
- 数据目录骨架只 `mkdir -p`,**已存在的配置文件一个都没动、没读、没备份**;
- 文件是**先写暂存名、整份就绪后再改名**(`mv`),半路失败不留半个发布目录。

**它不写什么**(这一点比它写什么更重要):

- **不执行任何服务管理命令**:不装载、不卸载、不重启、不重新拉起服务;
- **不写 `~/Library/LaunchAgents`**(只读出来做差异对比);
- **不改 `~/.claude/settings.json` / `~/.codex/config.toml` / `~/.zcode/v2/config.json`**。

发布物自检:清单(`lib/paths.js` 的 `RELEASE_ITEMS`,白名单)内逐项复制,然后逐条核
`FORBIDDEN_IN_RELEASE`(`providers.json`、`routes.json`、`slots.json`、`sessions.json`、
`logs`、`backups`、`.run`、`.git`、`.env`、`node_modules`)——**出现即失败并拒绝安装**。
白名单而不是黑名单:黑名单漏一项就是把带 Key 的文件或本机状态打进发布物。

> 脚本开发完成**不等于**已获得在线运行授权。落地服务配置与切换服务是另一件事。

---

## 3. 发版制品与校验

推 `v*` tag 触发 Release 工作流(`.github/workflows/release.yml`)。它**先跑 `npm test` 与
`npm run smoke`,均通过后**才打包并创建 GitHub Release。

制品**只来自显式清单**(`scripts/release-manifest.js`),不用裸 `git archive HEAD`。差别不只是
"少几个文件":清单是显式的,忽略规则被改错、或运行数据被人 `git add -f` 进索引时,制品仍然
只含清单内的文件。打包方式是把清单作为路径参数交给 `git archive`(**不用目录参数**——目录参数
整棵子树照收、只认 git 跟踪状态)。

```bash
node scripts/release-manifest.js paths                  # 打印要交给 git archive 的文件路径
node scripts/release-manifest.js release-info --version <v> --revision <40位sha> [--code-revision <64位哈希>]
node scripts/release-manifest.js check <解包目录>        # 校验制品内容
```

每个制品附带三样可核对的东西:

1. **`.sha256` 校验和** —— `shasum -a 256 -c mixrouter-<版本>.tar.gz.sha256`(或用 `sha256sum`);
2. **`RELEASE-INFO.json`** —— 版本、`revision`(git SHA)、`code_revision`(运行期源码指纹);
3. **发布说明正文** —— 版本与源码修订、兼容性、回退步骤。

**版本、源码修订、运行期指纹是三个不同的东西**:

| 名字 | 是什么 | 怎么核对 |
| --- | --- | --- |
| `version` | `package.json` 的 `version` | `./mixctl status` 的「版本」行 |
| `revision` | `git rev-parse HEAD`,对外可核对的 git SHA | `RELEASE-INFO.json` / Release 正文 |
| `code_revision` | `lib/runtime-code.js` 的 `codeRevision()`——对 `mixrouter.js` + `lib/**/*.js` 排序后逐个哈希 | `./mixctl status` 的「代码」行、控制台/接口自报的 `code_revision` |

控制台自报的指纹应与制品里的 `运行期源码指纹` 一致;**不一致说明跑的不是这份代码**。
`codeRevision()` **不把 key / 槽位 / 会话 / 日志等运行时数据算进去**,也不按 mtime 猜——
所以改这些配置不会误报"源码已更新"。

---

## 4. 升级(手动,有窗口)

```bash
# 1. 装新版本到新发布目录(不碰当前运行的目录)
scripts/install-macos.sh --apply --yes

# 2. 在授权后的空闲窗口里停服务,等旧写入者完全退出
./mixctl stop
./mixctl status                      # 必须显示「未运行」

# 3. 切换 current 指针(install 脚本已打印上一版路径,可直接抄)
ln -sfn <新发布目录> <安装根>/releases/current

# 4. 重新装载服务配置并启动,核对加载的是新修订
./mixctl start
./mixctl status                      # 「代码」行必须显示「已加载当前源码 <新 code_revision>」
```

几条纪律:

- **不要让两个版本同时写同一个数据目录。** 旧进程完全退出并确认之前,不启动同数据目录的新进程。
- 服务配置(LaunchAgent)的落地与切换**由人工在授权后执行**;`install-macos.sh` 只把建议内容写到
  发布目录的 `launchd/` 下给你对比,不写进 `~/Library/LaunchAgents`。
- 切换后检查代码与资源版本:`./mixctl status` 看代码指纹,
  `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8788/` 看控制台能开。
- **`/healthz` 回 200 不能当作升级成功的证据**——它只说明进程活着。判据是 `code_revision`。
- 本轮**不承诺零停机或无损热切换**。`mixctl` 的 4000ms 强杀线不适用于所有 launchd 操作;
  现有退出窗口也不足以排空长会话。

---

## 5. 回退

```
回退 = 用旧版制品替换代码,数据目录不动。
```

```bash
# 1. 先停服务再换代码
./mixctl stop
./mixctl status                      # 必须显示「未运行」

# 2. 用旧版制品附带的 .sha256 核对完整,解压到发布目录
shasum -a 256 -c mixrouter-<旧版本>.tar.gz.sha256
tar -xzf mixrouter-<旧版本>.tar.gz -C <发布目录>

# 3. 切回旧发布目录,或直接恢复上一版的 current 指针
ln -sfn <旧发布目录> <安装根>/releases/current

# 4. 启动,核对跑的是旧版代码
./mixctl start
./mixctl status                      # 「代码」行应与旧版 RELEASE-INFO.json 的 code_revision 一致
```

### ⚠ 数据格式没有版本闸门,不能盲目回退

**当前持久化格式没有"拒绝读取"的版本闸门**:读取侧只做形状归一化,不会因 `version` 高于本版
而报错(`providers.json` 落盘为 `version: 2`,`sessions.json` / `slots.json` 为 `version: 1`,
但读的时候都不看这个字段)。读取侧对**旧版本**是向前兼容的(v2.0 的裸数组渠道库仍可读、缺少
`version` 字段按当前格式解析),但**反方向没有保护**。

所以:

- **若升级没有改变** `providers.json` / `routes.json` / `sessions.json` / `slots.json` 的**结构**,
  旧代码可以直接沿用现有数据。
- **若曾用更新版本改写过这些文件**,回退前先**备份对比确认旧代码能解析**再做。两个只读工具:

  ```bash
  ./mixctl backups                          # 列出三处备份池与保留上限
  ./mixctl backups --diff <备份名>           # 预览一份备份与现役文件的差异(值已脱敏)
  ```

  解析不了就**停止回退并保留现场**,不要用旧快照覆盖用户后来保存的新设置。
- **无法无损处理时停止自动回退**,保留全部现场,不覆盖后续写入。

**回退恢复旧代码且保留兼容的新配置**——这是目标形态,不是自动保证。上面第 3 步的
`ln -sfn` 只换代码指针,数据目录一个字节不动;兼容性由你按上一段核对。

### 不适用 `mixctl restore` 的场合

`mixctl restore` 是**配置备份还原**,不是版本回退工具,别拿它当回退手段。它的边界:

- **默认只预览**,只有显式 `--yes` 才写入;`--dry-run` 与 `--yes` 不能同时使用。
- 只接受受管文件**原目录**里的 `.bak-mixui-*`,不接受任意文件复制;未给 `--file` 时按备份名
  推导受管现役文件,推不出或有歧义就拒绝(`undecidable_target`)。
- 备份和现役文件都必须存在且为**普通文件**;拒绝符号链接、硬链接、目录和超过 **512KiB** 的文件。
- 备份内容须通过 UTF-8 与格式校验后才恢复;TOML 只接受普通表及单行字符串、布尔、十进制数
  ——合法但超出这个子集的语法(数组、内联表、多行字符串)报 `unsupported_toml`。
  **这是拒绝自动恢复,不是判定原配置一定损坏**;先自行检查原文件与备份,不要为了让命令通过
  而删掉配置。
- 写入前会另存**安全备份**,保留全部旧备份,**不执行轮换**;原子替换后**不会自动重启任何进程**。

```bash
./mixctl restore <备份名>                        # 与 --dry-run 相同,不写文件
./mixctl restore <备份完整路径> --file <受管现役路径> --json
./mixctl restore <备份名> --yes                   # 确认预览后执行恢复
```

恢复前请**停止对应客户端和路由器**,成功后再重启。`providers.json` 恢复后要重启 mixrouter——
**运行中的路由器内存不会自动刷新**。

---

## 6. 备份在哪、保留多久

| 位置 | 内容 | 保留 |
| --- | --- | --- |
| 与现役文件**同目录**的 `<文件>.bak-mixui-<时间戳>-<随机>` | 每次改写客户端配置 / 渠道库前自动留一份 | 同前缀按**纯字典序**排序,删掉最前面 `max(0, len - keep)` 个;**`keep = 5`** |
| `<安装根>/backups/` | 历史备份归档(手工核对后移入) | 本地留存,`.gitignore` 已加 `/backups/`,不进提交与推送 |
| `<文件>.bak*` / `*.bak` / `*.bak-*` / `*.bak.*` | 手工排查/编辑留下的副本 | 不入库 |

**命名的契约性**(改这里要同步三处):

```
现行  <base>.bak-mixui-YYYYMMDD-HHMMSS-mmm-rrrr    毫秒补 3 位 + 随机段 4 位 hex
历史  <base>.bak-mixui-YYYYMMDD-HHMMSS             秒级(同秒内两次备份会静默覆盖)
```

保留池是**按前缀捞**的,不按格式捞,所以历史秒级名字磁盘上可能还躺着——清点结果里用 `legacy`
标出来,因为"这一份没有毫秒,它不保证唯一"。

清点时会告诉你**下一次备份会删哪几份**(`pool-watch` 在删除**发生之前**算出来),但**删除照做**,
没有"停下等我另存"这一步。**池满时轮换预警会随响应体返回给控制台面板,也进服务端日志**——
别只在服务端日志里找。

现在有备份池的三处:数据目录的 `providers.json`、Claude 的 `settings.json`、Codex 的 `config.toml`
(`lib/backup/targets.js` 的 `DEFAULT_TARGETS`)。**ZCode 的备份暂未纳入这张清点表。**
路径可分别用 `MIXR_DATA_DIR`、`MIXR_CLAUDE_SETTINGS`、`MIXR_CODEX_CONFIG` 覆盖。

`providers.json` 值得特别说明:它是全仓**唯一装全部渠道明文 api_key** 的文件。2026-09-27 之前它是
唯一"会被改写、却没有任何备份"的活文件,`[data]` 那个池子从建成起恒为 0 份——面板上看着
"这里有备份在管",实际一份都不会有。现在落盘前先备份(`writeJsonAtomic` 的 `backup` 选项),
保留池同样默认 5 份。

---

## 7. 升级/回退前的最小核对清单

```bash
./mixctl status                       # 进程、版本、代码指纹、端口
./mixctl backups                      # 三处备份池的份数与下一次会删谁
./mixctl ls                           # 渠道、规则、当前生效、配置漂移
node -v                               # ≥ 18
curl --fail http://127.0.0.1:8787/healthz
```

- [ ] 手上有一份**可核验的源码归档**(制品 + `.sha256`,或 Git bundle)。
- [ ] 数据目录已固定(`MIXR_DATA_DIR` 显式设置),不跟着代码目录走。
- [ ] 旧版本完全退出,`./mixctl status` 显示「未运行」。
- [ ] 新旧代码不会同时写同一个数据目录。
- [ ] 升级/回退后 `./mixctl status` 的「代码」行与预期的 `code_revision` 一致。
- [ ] 需要动配置时,先 `./mixctl backups` 核对备份池,再 `--diff` 预览。

演练请在**独立 HOME、数据目录、端口和测试服务标识**下做,**不要把在线实例当演练环境**,
也不要改现网 LaunchAgent。

> 关于"回退恢复旧代码且保留兼容的新配置;旧版不能读取的数据版本必须阻止盲目回退"这条验收:
> 前半句是上面第 5 节的流程,**由人执行**;后半句**当前没有自动机制实现**——没有版本闸门,
> 无法自动识别"旧版读不了的数据版本"。在补上版本闸门之前,这一步靠上面的 `--diff` 人工核对。
