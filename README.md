# Mixrouter

[![CI](https://github.com/yange0793-dot/mixrouter/actions/workflows/ci.yml/badge.svg)](https://github.com/yange0793-dot/mixrouter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A518-brightgreen)](package.json)

本地模型路由器 + 客户端配置切换器,一个进程同时吃两种协议:

- **Claude Code(Anthropic 协议)`/v1/messages` + Codex(OpenAI 协议)`/v1/responses`**
  都由 :8787 统一路由;**只挂 Codex / OpenAI 型通道的模型也能直接给 Claude Code 用**——
  渠道标 `wire_api: responses` 就翻 Responses,标 `wire_api: chat` 就翻 Chat Completions,
  两条都是进程内双向转换,不用在客户端那侧再挂一个转换代理
- **同一个 Agent 的多个对话可以走不同渠道(key)**:Claude Code 带 `x-claude-code-session-id`,
  Codex 带 `session-id`/`thread-id`(body 里是 `prompt_cache_key`),代理以它为「对话」身份,
  把渠道池的成员按会话粘性分配——开三个对话就是三个渠道的 key 在并发,
  且一个对话内不会中途换渠道打断 prompt 缓存
- **Agent 支持 Claude Code / Codex / ZCode**。渠道按 Anthropic / OpenAI 两组复用，无需为 ZCode 重复保存 Key；
  **「切换」**让 Claude Code / Codex 直连渠道，**「接入 ZCode」**注册模型，**「路由模式」**指向本地代理（写入前自动备份）。
- **路由核心**:按模型名匹配规则,目标可绑单一渠道,也可绑**渠道池**(按策略分发);
  规则可用 `app` 限定只对某一组生效
- **子代理槽位(v3.2)**:给每个槽位(opus/sonnet/haiku/主模型,或 Codex 自拟槽名)绑定
  「渠道 @ 模型」,客户端用别名 `mixr-<槽名>` 发请求即按槽位落点分发,优先于路由规则——
  后台任务走便宜渠道、子代理走指定渠道,由你自由路由
- **失败转移**:池里首选渠道 429/5xx/连不上时,趁还没给客户端写字节自动换下一个,并把该渠道打入冷却
- **响应式控制台**：Agent 选择、概览统计、渠道搜索与启停筛选、直连/路由状态与配置漂移提示；
  会话列表可手动改绑，路由编辑器支持渠道池、策略、优先级和匹配条件，请求日志支持多条件筛选。
  支持键盘操作和窄屏布局；连接中断会明确显示离线，路由草稿不会被后台轮询覆盖。

四份分档文档：**[快速开始](docs/quick-start.md)**（在哪里改什么——起服务、加渠道、配路由、
接客户端、跑测试）、**[路由与会话](docs/routing-and-sessions.md)**（匹配顺序、槽位、池策略、
会话级 Key/槽位覆盖、协议互转、压缩分流）、**[故障排查](docs/troubleshooting.md)**（按症状查：
503 分型、僵尸引用、冷却熔断、Key 失效、粘性异常、日志在哪）、
**[升级与回退](docs/upgrade-and-rollback.md)**（三条路径、安装脚本、制品校验、回退边界——
**当前持久格式没有版本闸门，回退需人工核对兼容性**）。下面的章节是这几份文档的完整原理与实测证据。

```
~/mixrouter/
├── mixrouter.js              # 启动与共享状态编排、代理转发接线
├── mixctl                    # 管理命令(含 sessions / slots / route / explain / backups / restore / logs)
├── public/index.html         # Web 控制台(渠道 / 路由 / 槽位 / 会话 / 请求日志)
├── providers.json            # 渠道(含 key,0600,勿提交;模板见 providers.example.json)
├── routes.json               # 路由规则(本地运行时状态,勿提交;模板见 routes.example.json)
├── sessions.json             # 会话→渠道绑定(运行时状态,含对话标签,勿提交)
├── slots.json                # 子代理槽位(运行时状态,勿提交)
├── logs/                     # server.log + requests.jsonl(UTC 日界/5MiB 轮转,默认保留 30 天)+ responses/(响应归档);launchd.log 与归档另有一套超期清理,见「运行期日志清理」
├── scripts/
│   ├── import-ccswitch.js    # 从 cc-switch 备份库导入渠道(claude + codex 两组)
│   ├── smoke-offline.js      # 离线端到端验收:零 Key、不碰真配置、不占 8787/8788
│   ├── diagnose-upstream.js  # 默认离线故障注入;另有须明确确认的单渠道限量诊断
│   ├── launchd-run.sh        # LaunchAgent 入口(可选外壳,仅 macOS)
│   └── build-app.sh          # 打包桌面应用(可选外壳,仅 macOS + CommandLineTools)
├── lib/                      # 拆分出来的模块(路由/协议翻译/备份/会话/HTTP/日志……),主文件只留编排
│   ├── backup/               # 备份池:命名模板、清点、写前预警、目标表
│   ├── http/console.js       # 控制台 API、同源写保护、状态事务与静态页面
│   ├── http/body.js          # 请求读体、对象校验与代理超限排空
│   ├── routing/  session/  wire-*.js
│   └── ...
├── test/                     # node --test 套件:纯函数单测 + 切换夹具 + 代理/会话/翻译全链路集成
├── docs/                     # 开发文档(快速开始 / 路由与会话 / 故障排查 / 升级回退 / 离线运行与验收）+ changes/ 改动记录
└── .github/workflows/        # CI(Node 18/22/24 矩阵)与 tag 发版(测试不过不发版)
```

## 运行

首次运行需要 Node.js ≥ 18 和本私有仓库的读取权限。核心服务只用 Node 内置模块,无需 `npm install`;
macOS 桌面外壳另外需要 CommandLineTools,不影响直接运行服务。

```bash
git clone --branch main https://github.com/yange0793-dot/mixrouter.git
cd mixrouter
node --version
npm run smoke                 # 离线验收;临时实例和 mock 上游,不需要 Key
npm start                     # 前台运行服务;另开终端执行下面两条
curl --fail http://127.0.0.1:8787/healthz
open http://127.0.0.1:8788/     # macOS;其他系统在浏览器打开同一地址
```

控制台添加渠道和模型后,再按下面的客户端接入说明配置。没有渠道 Key 也能运行控制台和离线验收,
但不能转发到真实模型。日常管理命令:

```bash
npm start                     # 或 ./mixctl start(后台常驻 + .run/mixrouter.pid)
./mixctl stop
./mixctl restart
./mixctl status
./mixctl ls
./mixctl sessions
./mixctl slots
./mixctl logs                  # 需服务运行;默认内存中最近 20 条,可用 logs 50 指定条数
./mixctl open
./mixctl help
```

其余命令的参数格式如下,尖括号里的内容要换成实际值,方括号表示可选:

```text
./mixctl explain <claude|codex> <model> [--kind <kind>] [--session <cc:…|cx:…|fp:…|cxf:…>] [--ua <s>] [--body <文本>] [--json]
./mixctl explain <model> [codex]                                            (app 缺省 claude)
./mixctl explain --input <file|-> [--json]
./mixctl split <主渠道ID> <主模型> <子代理渠道ID> <子代理模型> [--apply]
./mixctl split subagent <渠道ID> <模型> [--apply]
./mixctl route <claude|codex|zcode> [anthropic|responses|chat] [--slots]
./mixctl backups [--json] [<文件名前缀>]
./mixctl backups --diff <备份名> [--file <现役路径>] [--json]
./mixctl restore <备份名或路径> [--file <受管现役路径>] [--dry-run | --yes] [--json]
./mixctl logs [n] [--history] [--since <时间>] [--until <时间>] [--cursor <游标>] [--limit <条数>] [--json]
./mixctl logs [n] [--app <claude|codex>] [--provider <渠道>] [--model <模型>] [--session <会话>] [--status <ok|err|状态码>] [--slot <槽名>] [--err_class <错误分类>]
./mixctl sessions
./mixctl sessions config <完整会话键> [--json]
./mixctl sessions set-key <完整会话键> <渠道ID> <KeyID|--inherit> [--json]
./mixctl sessions set-slot <完整会话键> <槽名> <渠道ID> [--model <模型>] [--key-id <KeyID>] [--json]
./mixctl sessions clear-slot <完整会话键> <槽名> [--json]
./mixctl sessions reset <完整会话键> --yes [--json]
./mixctl gc [<天数>] [--apply]
```

`route` 的协议参数只用于 ZCode,省略时默认 `anthropic`;Claude Code 和 Codex 分别按各自协议接入。
`--slots` 只对 `route claude` 有效。`route` 会写入客户端配置,查询状态请用 `status` 或 `slots`。
备份命令的例子与限制见下面的「备份清点与差异预览」和「备份还原」。两行 `logs` 的选项可以组合,
时间接受 ISO 时间或 epoch 毫秒;查询范围与分页限制见「请求日志与历史查询」。
`sessions` 不带子命令时仍是活跃对话列表;子命令读写**单条会话**的 Key 与槽位覆盖,见
「会话级 Key 与槽位覆盖」;它只认渠道内已有的 Key ID,不接受 Key 明文。

- **代理端口 8787**,按端点自动分派到对应渠道组:

  | 端点 | 协议 | 渠道组 |
  | --- | --- | --- |
  | `POST /v1/messages`、`/v1/messages/count_tokens` | Anthropic | Claude Code |
  | `POST /v1/responses` | OpenAI responses(Codex 母语) | Codex |
  | `POST /v1/chat/completions` | OpenAI chat | Codex(`wire_api=chat` 的渠道) |
  | `GET /v1/models` | 只读模型清单 | Codex 组 + 路由目标 |
  | `HEAD <上面任意端点>` | 探活(供客户端探测) | — |

  响应头带 `x-mixrouter-app` / `x-mixrouter-provider` / `x-mixrouter-model` / `x-mixrouter-session` 便于排查。
- **控制台 8788**：顶部可选 Claude Code / Codex / ZCode；渠道支持搜索、筛选、测试、编辑、删除及客户端接入。
  渠道弹窗里的「模型列表」按行编辑(和多 Key 清单一个模式):一行一个模型,每行是个下拉,候选是本组
  渠道登记过的模型名;要写没登记的就选「自定义模型…」,那一行就地切成输入框。第一项作主模型,
  支持 `[1M]` 后缀;保存时按行序提交、去重、丢掉空行。它同时是「渠道」页子代理槽位表里落点模型下拉的候选。
  落点模型也是下拉(渠道模型列表 + 当前值 + 「自定义模型…」),渠道没登记的模型名照样能写进去——
  服务端槽位接口只校验字符串,不比对渠道模型表。
  配置状态与库内记录不一致时显示漂移告警；另有路由编辑、会话列表与实时请求日志。
- **切换(Claude Code)**:只改 `~/.claude/settings.json` 的 env 里 `ANTHROPIC_BASE_URL /
  AUTH_TOKEN / MODEL`(+ 可选槽位 `ANTHROPIC_DEFAULT_OPUS/SONNET/HAIKU_MODEL` 与
  `CLAUDE_CODE_SUBAGENT_MODEL`——用的是渠道库里遗留的映射(早期导入的渠道可能带),
  控制台**不再**编辑渠道级模型映射:槽位改在「渠道」页的子代理槽位表里管),其余键原样保留。
  没填映射、而客户端当前还是 `mixr-*` 槽位别名的槽会一并清掉——否则直连之后客户端会把
  `mixr-haiku` 当模型名发给真实上游;手设的真实模型名一律不碰。
  标了 `wire_api: responses` 的渠道**会被拒绝切换**(它只挂 Codex 型通道,直连后
  `/v1/messages` 必然失败),控制台里那颗按钮也是禁用的,请改用路由模式。
- **切换(Codex)**:对 `~/.codex/config.toml` 做外科手术——顶层 `model / model_provider`
  原位替换,追加 `[model_providers.mixr-*]` section(沿用本机已验证的
  `experimental_bearer_token` 模式,不依赖 auth.json),用户自己的 section 一律不碰;
  二次切换会清掉旧的 mixr section 不留垃圾。
- **Codex 全局配置面板**(控制台「渠道」页切到 Codex 时显示,走 `GET/POST /api/codex/config`):
  只读展示全局默认配置——主模型/审查模型(`review_model`,缺省跟随主模型)、上下文窗口
  (区分显式配置与本地模型目录)、自动压缩阈值、模型能力目录、配置文件路径,以及读取到的警告。
  它读的是**本机全局默认配置,不代表已运行会话**;命令行、profile 与项目覆盖需另行确认。
  - 两个写操作都要带 `revision`(对不上返回 409 要求刷新),写前自动备份:
    **保存推理设置**只改顶层 `model_reasoning_effort`,档位必须来自当前模型的本地能力目录
    或设为「自动」; **同步模型能力目录**把已有目录里已知落点的能力复制到 `mixr-*` 别名,
    未知模型不猜测(`unknown_aliases` 如实返回)。
  - 当前选了 Codex **profile** 时拒绝改写全局配置(报错而不是静默改);
    修改后需重启 Codex 生效,不改 Claude 配置。
- **Claude.app 桌面端的配置永远不碰**(见旧训)。
- **兼容监听**:`MIXROUTER_ALT_PORTS=15721`(逗号分隔)时,本进程在别的端口上也服务同一个代理——
  用于接管「旧客户端把 BASE_URL 写死到旧代理端口」的场景,切换后**正在跑的会话不必重启**。
  best-effort:端口被别人占着只告警,不影响主端口。

### 备份清点与差异预览

`mixctl backups` 不需要服务运行,只读取本地备份,不会创建、改写或删除文件,也不会还原配置。
当前清点 `providers.json`、Claude Code 的 `settings.json` 和 Codex 的 `config.toml` 三处备份池;
ZCode 的备份暂未纳入这张清点表。路径可分别用 `MIXR_DATA_DIR`、`MIXR_CLAUDE_SETTINGS`
和 `MIXR_CODEX_CONFIG` 覆盖。

```bash
./mixctl backups                       # 列出三处备份池
./mixctl backups settings.json         # 按文件名前缀筛选
./mixctl backups --json                # JSON 输出
./mixctl backups --help                # 查看完整参数
```

先从清单复制一份真实备份名,再预览它与现役文件的差异:

```text
./mixctl backups --diff <备份名>
./mixctl backups --diff <备份完整路径> --file <现役文件路径> --json
```

未给 `--file` 时,命令根据 `.bak-mixui-` 前的文件名寻找受管文件,并在结果中标明推导路径;
无法确定或存在歧义就报错,需要用 `--file` 指定。`--file` 只能与 `--diff` 一起使用。
差异预览由比较模块脱敏,但这里只启用形状匹配,没有加载已知密钥清单,自定义格式的密钥可能漏掉;
输出发给别人之前仍要检查。

### 备份还原

`mixctl restore` 是本地命令,不需要服务运行。**默认只预览**,只有显式 `--yes` 才会写入;
`--dry-run` 和 `--yes` 不能同时使用。恢复前先停止对应客户端和路由器,成功后再重启。

```text
./mixctl restore <备份名>                         # 与 --dry-run 相同,不写文件
./mixctl restore <备份完整路径> --file <受管现役路径> --json
./mixctl restore <备份名> --yes                    # 确认预览后执行恢复
```

- 范围与备份清点相同,只接受受管文件原目录里的 `.bak-mixui-*` 备份;不接受任意文件复制。
  未给 `--file` 时按备份名推导受管现役文件,推不出或有歧义就拒绝。
- 备份和现役文件都必须存在且为普通文件;拒绝符号链接、硬链接、目录和超过 512KiB 的文件。
  备份内容须通过 UTF-8 和格式校验后才恢复;现役内容不必解析成功,但写入前会另存安全备份,
  保留旧备份,再原子替换。
- TOML 只接受普通表及单行字符串、布尔、十进制数。合法但超出这个子集的 TOML 也会报
  `unsupported_toml`,例如数组、内联表和多行字符串;这是拒绝自动恢复,不是判定原配置一定损坏。
  此时先自行检查原文件与备份,不要为了让命令通过而删掉配置。

### 请求日志与历史查询

`mixctl logs` 通过 `lib/cli/logs.js` 的 `runLogs` 调用运行中服务的 `GET /api/logs`,
不再整份读本地日志。**服务必须运行**;默认查当前进程内存环(最近 500 条记录),默认返回最近 20 条。
重启后内存环重新开始,要查旧记录请显式使用 `--history`。

```bash
./mixctl logs 50 --app claude --slot subagent --json
./mixctl logs --status err --err_class timeout
./mixctl logs --history --since 2026-09-01T00:00:00Z --until 2026-09-29T23:59:59.999Z --limit 100 --json
```

- `--since` / `--until` 包含两端边界,接受 ISO 时间或 epoch 毫秒;建议带 `Z` 或明确时区。
  `--provider`、`--model`、`--session`、`--err_class` 是忽略大小写的子串筛选,`--slot` 精确匹配;
  `--status` 接受 `ok`、`err` 或具体状态码。
- `--history` 回读当前日志、旧 `.old` 和新归档(含 gzip),每页最多 1000 条。
  响应给出 `scope`、跳过坏行/超长行的 `skipped` 和可选 `next_cursor`。下一页用
  `--cursor <next_cursor>` 并保留原筛选条件;它隐含 `--history`,不必重复指定。
- 游标是当前进程的历史快照,按物理追加顺序从新到旧读取,不是按时间戳重新排序;
  翻页期间新增记录不挤进该快照。游标最多保留 15 分钟,进程最多保存 32 个快照;
  重启、快照被淘汰或底层归档变化可能使其失效。`CURSOR_EXPIRED` 时重新发起历史查询,
  `CURSOR_INVALID` 时检查游标和筛选条件,不能把游标当永久书签。
- 请求日志按 **UTC 跨日和 5MiB 大小**轮转,使用不覆盖的唯一归档名,默认保留 30 天;
  保留清理只处理本模块的新归档。旧 `requests.jsonl.old` 可查但不覆盖、不压缩、不自动清理。
  gzip 默认关闭,用 `MIXR_LOG_COMPRESS=on` 启用新归档压缩;
  `MIXR_LOG_RETENTION_DAYS` 可设为 0–36500 天,默认 30,`0` 表示一直保留。
  这些环境变量须在启动服务前设置,不改变旧 `.old` 的保留方式。
- `GET /api/stats` 聚合当前内存窗口;加 `history=1` 则查磁盘历史,可带相同时间与筛选条件。
  两者的 `by_slot` 都按日志里明确记录的槽位累计请求、输入/输出 token 和缓存 token;
  空槽记为 `none`,缺少槽位字段的旧日志记为 `unknown`,不拿模型名或会话类型猜槽位。
  两种统计均返回 `scope` 和 `range`,明确内存/磁盘来源与实际记录范围;
  历史统计另带跳过条数,不提供历史延迟分位数。这是用量统计,不是价格换算或预算限流。
- 控制台「请求日志」页的「分槽用量」直接展示 `/api/stats.by_slot` 中每槽的请求数、输入/输出 token
  和缓存读 token。当前 UI 读取内存最近最多 500 条的全量窗口,标明实际时间范围,
  **不是全天用量或费用,不受下方日志筛选影响**;尚无历史/全天切换控件。
  `none` 显示未命中槽,`unknown` 显示旧日志未知;旧服务缺字段或读取失败时明确标为未提供/陈旧,
  不用零伪装缺失数据,已有快照保留并提示。随日志页进入加载,自动刷新开启时每 5 秒更新。

### 常驻(可选,launchd)

想要「开机常驻 + 崩了自愈」,放一个 LaunchAgent(`~/Library/LaunchAgents/com.<用户名>.mixrouter.plist`)
指向仓库里的 `scripts/launchd-run.sh` 即可:

```xml
<key>ProgramArguments</key><array>
  <string>/bin/sh</string><string>/绝对路径/mixrouter/scripts/launchd-run.sh</string>
</array>
<key>WorkingDirectory</key><string>/绝对路径/mixrouter</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
```

- 脚本先写 `.run/mixrouter.pid` 再 `exec`(exec 不换 PID),所以 `mixctl status|stop` 认的是同一个进程,
  launchd 起和手动起不是两套状态;
- 正常退出(exit 0)不会被拉起,`mixctl stop` 停得住;非正常退出(如 `kill -9`)由 launchd 在几秒内自愈;
- `mixctl start` 检测到本机装了 `*.mixrouter.plist` 就直接 `launchctl kickstart`,不额外派生野进程;
- 节点路径:脚本先找 `PATH` 里的 node,再兜底 `~/.nvm/versions/node/*/bin/node`。

## 桌面应用(原生窗口,不用浏览器)

控制台是本机网页,但不必用浏览器开——`scripts/build-app.sh` 把它包成一个原生 macOS 应用:

```bash
./scripts/build-app.sh                    # 编译 + 组装 + ad-hoc 签名 → ~/Applications/Mixrouter.app
open ~/Applications/Mixrouter.app
```

- 单文件 AppKit + WKWebView(`app/MixrouterApp.swift`,约 300 行),只用 CommandLineTools 里的
  `swiftc` 编,不装依赖、不联网;窗口位置大小记住,菜单栏有标准「编辑」菜单(网页里能复制 key)。
- **只显示与遥控,不管服务生命周期**:启动先探 `/healthz`,已经在跑就只加载页面、**绝不重启**
  (重启会打断正在跑的会话);探不到才 `./mixctl start` 并等就绪,起不来就把 `mixctl` 的原话摆在窗口里。
  工具栏/菜单:重载(⌘R)、重启本地服务(带二次确认)、打开日志文件夹。
- 仓库根烘进 `Info.plist` 的 `MixrouterRepoRoot`,应用靠它找 `mixctl` 与 `logs/`;
  仓库挪了重建一次,或临时用 `MIXROUTER_REPO=/新/路径` 启动(另有 `MIXROUTER_CONSOLE_URL` 换控制台地址)。
- 旧版浏览器唤起脚本保留在 `app/legacy-launcher.sh`,已改为自动定位仓库。

## 路由模式(让客户端走代理)

渠道列表右上角的 **⇄ 路由模式** 按钮把客户端整体指到本机代理,此后请求按「路由」页的规则分发到不同渠道;
想改回直连某一家的 key,点那家渠道卡片上的「切换」即可。

```bash
./mixctl route claude     # 等价于手改:ANTHROPIC_BASE_URL=http://127.0.0.1:8787
./mixctl route codex      # config.toml 顶层 model_provider 换成 mixr-router
./mixctl route codex --slots # 显式应用 Codex main/reviewer 槽位到 model/review_model
```

- Claude Code:`ANTHROPIC_BASE_URL` → `http://127.0.0.1:8787`,
  `ANTHROPIC_AUTH_TOKEN` 填任意占位值(代理不校验,**模型名与槽位保持不动**——路由规则就按它匹配)。
- Codex:`base_url` → `http://127.0.0.1:8787/v1`,`wire_api = "responses"`,
  `experimental_bearer_token = "mixrouter-local"`(占位),**顶层 `model` 保持不动**。
- 真实 key 全部留在 `providers.json` 里,代理转发时才注入;客户端配置里不再有上游 key。

## ZCode 接入

1. 控制台选择 **ZCode**，再选 Anthropic、OpenAI Responses 或 OpenAI Chat 协议。
2. 复用对应组的渠道，点击 **接入 ZCode** 注册直连配置；也可点击 **接入路由** 注册本地代理配置。
3. 在 ZCode 的模型选择器中选择 **Mixrouter · …** 模型。如新条目未出现，请重启客户端并新建会话。

只写入桌面端 `~/.zcode/v2/config.json` 的自有 provider 条目，**不会修改默认模型、已有会话、其它服务商或 CLI 扩展配置**。
控制台显示的是“已注册的接入配置”，不是正在运行的 ZCode 会话所选模型。原文件损坏或自有名称发生冲突时拒绝覆盖；写入使用自动备份与原子替换。

| 接入协议 | ZCode provider kind | 复用渠道组 |
| --- | --- | --- |
| Anthropic | `anthropic` | Claude / Anthropic |
| OpenAI Responses | `openai` | Codex / OpenAI |
| OpenAI Chat | `openai-compatible` | Codex / OpenAI 中的 chat 渠道 |

ZCode 流量在路由、会话、日志中按所选协议归组，不单独冒充第三种协议。
路由接入需要对应组至少有一个启用且已填写模型的渠道，真实上游 Key 仍留在 Mixrouter 中。

```bash
./mixctl route zcode                 # 默认 Anthropic
./mixctl route zcode responses       # OpenAI Responses
./mixctl route zcode chat            # OpenAI Chat
```

## 子代理槽位(v3.2)

想让 Claude Code 的后台任务走便宜渠道、子代理走指定模型,或给 Codex 的多角色 worker 各配各的上游?
给槽位绑定「渠道 @ 模型」,客户端拿别名当模型名发请求,代理按槽位精确分发,**优先于一切路由规则**:

- **Claude Code 五个固定槽**:`main`(写 `ANTHROPIC_MODEL`)/ `opus` / `sonnet` / `haiku`
  (写对应 `ANTHROPIC_DEFAULT_*_MODEL`)/ `subagent`(写 `CLAUDE_CODE_SUBAGENT_MODEL`)。
  槽位表在控制台「**渠道**」页(子代理槽位面板),配置后点**「应用槽位到客户端」**,
  env 写入别名(`mixr-opus` 等,自动备份;未配置槽的旧 `mixr-` 别名会被清掉,手设的真实模型名不动)。
  此后 CC 的 Haiku 槽请求(标题生成、后台小任务)与子代理请求就会落到你选的渠道+模型上。
  (`fable` 槽已于 2026-09-27 移除:Claude Code 在当前接法下不消费 `ANTHROPIC_DEFAULT_FABLE_MODEL`,
  留着只是一行永不生效的死槽;加载时会从内存槽表清理旧 `fable` 和未知 Claude 槽,
  不因启动而改写磁盘槽表或客户端配置,Codex 的自定义槽保留。普通模型名中的 `fable` 不因此禁用。)
- **Codex 自拟槽名**:如 `worker`、`reviewer`。客户端处于路由模式后直接用:
  `codex exec -m mixr-worker` 或 `codex --model mixr-reviewer`;`GET /v1/models` 也会列出这些别名。
- 落点模型:Claude 槽绑定时选定;Codex 槽用渠道自带模型名。槽位请求不走会话粘性、不进渠道池,
  渠道停用/删除会得到明确的 `provider_disabled_error` / `no_route_error`。
- **槽位请求不改变对话的渠道**:它只代表"这一条请求"照槽位表走——既不会把对话重新绑到槽位渠道
  (否则下一条主模型请求跟着跑偏、prompt 缓存被打断),被手动改绑过的对话也不会反过来把槽位
  请求拽到被钉定的渠道上(那会把槽位的落点模型发给错的账号)。

```bash
./mixctl slots               # 查看槽位表(别名 → 渠道 @ 模型)
./mixctl route claude --slots   # 切路由模式并同时写入槽位 env
```

### 主链 + 子代理双路(v3.5)

「主链固定走便宜渠道(如 DeepSeek),子代理换来源(如 AgentRouter / anyrouter 的 Astra)」这类配置
原先要在控制台逐槽绑定,容易漏改某一槽、也容易在主链上发生漂移。`/api/claude/split` 把它收成一次原子操作:

```bash
# 主链四个槽统一绑 DeepSeek,子代理单独绑 Astra,并写入客户端别名
./mixctl split ds deepseek-v4-flash astra-a gpt-6-astra[1M] --apply
# 之后只换子代理来源(主链一字不动,客户端 env 也不重写)
./mixctl split subagent astra-b gpt-6-astra[1M] --apply
```

- 一次请求里 `main/opus/sonnet/haiku` 四个槽绑定同一个「渠道 @ 模型」,`subagent` 单独绑一个——
  这样任一副槽漏配都不会悄悄回落到主链模型上。
- **换来源只改槽位表**:已在运行的进程下一次请求就读到新落点(读内存槽表),不必重启;
  不带 `--apply` 时只落 `slots.json`,不碰客户端配置。
- **两路各用各的 Key**:转发时按命中渠道取 `ANTHROPIC_AUTH_TOKEN`,客户端送来的 `PROXY_MANAGED`
  或它自己的 token 不会顶替上游凭据——主链烧 DeepSeek 账号、子代理烧 Astra 账号,额度分开算。
- **重启不回放旧快照**:客户端 env 只在 `--apply` 时写一次,进程启动只读 `slots.json`,
  不会拿备份或启动时的快照反写槽位——这是原先「重启后子代理被改回旧模型」的根因。
- 校验前置:渠道必须存在且启用,缺 `main` 时会明确要求先建立主链,而不是留下一半配置。

## 多 Key 渠道(同一渠道多账号)

同一个 provider 底下有多把 key(多账号、多额度池)时,不必再建重复渠道:

- 渠道里存一份 **Key 清单**(`keys: [{id, label, key}]`)+ 一个**生效 Key**(`active_key`);
  普通转发、渠道测试、「切换」写客户端用生效那把(`api_key` 与它恒等);
  压缩内容规则可以另选固定 Key,见下一节,不改变渠道当前生效账号。
- 控制台渠道卡片的「API key」是一颗下拉:点一下即切账号,立即生效,不用重启。
- **老式单 Key 渠道同样能用**:磁盘上只有 `api_key`、还没有清单的渠道,控制台会把它显示成一条
  「账号1」(固定 id `klegacy`),卡片上也有下拉可点。在弹窗里「＋ 添加账号」加第二把时,
  那条留空的「账号1」按原 Key 解析——老 Key 不会被新清单挤掉(旧版就是这么丢的)。
  渠道一旦有清单,**弹窗顶栏那个单行 API Key 就不再参与保存**,清单是唯一真相。
- 编辑弹窗里可增删改 Key(已有的留空=不改;同一把 Key 只存一条);控制台只拿得到掩码,明文不出网。
- **与子代理槽位联动**:槽位的「渠道」选项显示所绑渠道当前生效的账号名——在渠道库里切了账号,
  上面槽位那一行跟着变;槽位绑的是渠道,换 Key 不需要重选槽位。
- 直连模式下换 Key 会与客户端配置漂移,点一下「重新写入」同步即可;路由模式下不用管。

### 压缩模型、Key 与上下文窗口

控制台「路由」页的压缩选择独立于普通路由草稿。选择渠道和模型后显式保存,同时更新两类压缩内容规则;
若原规则使用备池,改成单渠道会清掉该规则的池,控制台会先确认。`GET/POST /api/compact` 提供同一入口。

- Key 默认跟随渠道当前账号;选择固定 `key_id` 后,只影响压缩规则,不修改 `active_key`、槽位或普通转发。
  固定 Key 只支持单渠道,不能与 `pool` 并用。Key 被删、停用、重复或不可用时返回
  `provider_key_unavailable_error`,不会悄悄改用当前 Key 或其他账号。
- 压缩匹配只看末条 user 消息的直接文本及内置压缩签名;普通引用、历史文字或工具结果不应触发。
  它仍是内容分流,不把整个会话改绑到压缩渠道。
- 「压缩上下文窗口」编辑的是 Claude Code 磁盘配置里的 `autoCompactWindow`,
  接受 `100k`–`1M` token 或 `auto`;可选择全局、项目 `.claude/settings.json`、
  本地 `.claude/settings.local.json` 三层,项目/本地层须提供项目绝对路径。
  `auto` 只删除所选层的键并继承,不是关闭自动压缩,也不清除环境覆盖。
- `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 环境值优先;项目/本地配置也可能覆盖全局值。
  未提供项目目录时无法核对该项目的覆盖,界面显示的是磁盘设置,不冒充活会话实际窗口。
  保存使用 `expected_revision` 防止覆盖已变更的配置,已有文件先留私有备份;
  外部写入与保存仍不是跨进程锁。`GET/POST /api/compact/window` 提供同一入口。
- 保存不会热改运行中的会话,项目设置须新开会话或退出后在该项目目录继续会话。
  窗口值不是最终触发 token 数,还受客户端策略和模型上限影响;本控件不修改压缩禁用开关。

### 渠道的出站直连

渠道编辑里的「直连上游」保存 `direct: true`,仅让这个渠道的转发和探活跳过
`MIXR_UPSTREAM_PROXY` 的进程内 HTTP CONNECT 隧道,直连连接仍使用 keep-alive。
不勾选时沿用全局出站代理和 bypass 规则。它与「切换客户端为直连」是两件事,
不会改客户端配置,也不能绕过操作系统 TUN、VPN 或保证某条网络更快。

## 会话级渠道分发(v3 核心)

想让同一个 Agent 里**不同的对话用不同渠道的 key**(比如 A 对话烧 AgentRouter、B 对话烧另一个中转),
不用多开客户端,也不用改配置:把路由规则的目标设成**渠道池**即可。

**对话是怎么认出来的**——按可靠性依次兜底:

| 客户端 | 1 | 2 | 3 |
| --- | --- | --- | --- |
| Claude Code | `x-claude-code-session-id` 头 | body `metadata.user_id` 里的 `session_id` | 内容指纹 |
| Codex | `session-id` / `thread-id` / `x-client-request-id` 头 | body `prompt_cache_key`、`client_metadata.session_id` | 内容指纹 |

实测 codex-cli 0.154.0 每个请求都带 `session-id`(与 `prompt_cache_key` 同值),`resume` 续聊保持同一个 id。
都没有(自定义客户端)就用「system/instructions + 首条用户消息」做 sha1 内容指纹,同内容即同对话;
两种客户端的会话键互不串味(`cc:` / `cx:` 前缀)。

同一个对话里的所有请求——包括子代理、`count_tokens`、标题生成——都共享这个身份,
所以它们始终落在同一个渠道上,不会因为中途换 key 打断 prompt 缓存。

**分发策略**(规则里的 `strategy`):

| 策略 | 行为 | 适合 |
| --- | --- | --- |
| `round_robin`(默认) | 新对话依次落到下一个成员 | 均摊额度,最好预料 |
| `weighted` | 平滑加权轮询(nginx 式),按成员 `weight` 比例 | 主力渠道多分点 |
| `least_used` | 优先给当前挂载对话最少的成员 | 成员额度不等、想动态均衡 |
| `random` | 随机 | 无特殊要求 |

**手动改绑**:控制台「会话」页列出所有活跃对话(分组 / 短 id / 对话标签 / 当前渠道 / 请求数),
可以直接下拉改绑某个对话到本组的指定渠道——手动指定**压过**策略,且允许指定池外的渠道;
「日志」按钮跳到该对话的请求日志;「解绑」让它下次请求重新按策略分配。

**失败转移**:池里选中的渠道返回 429/5xx 或连不上时,代理会在**尚未向客户端写任何字节**之前
换下一个成员重试(默认最多试 3 个),并把坏渠道打入冷却(默认 60 秒,冷却期内不再被选中),
同时把该对话重新绑到成功的渠道。全部失败才回 502。

**会话绑定会落盘**(`sessions.json`)并在重启后恢复,避免代理重启导致对话中途换渠道;
空闲 12 小时(可调)自动过期。

相关环境变量:`MIXR_SESSION_TTL_MIN`(默认 720)、`MIXR_SESSION_MAX`(1000)、
`MIXR_COOLDOWN_SEC`(60)、`MIXR_MAX_ATTEMPTS`(3)、`MIXR_SESSION_LABEL=0`(关掉对话标签采集)。
超时/熔断/分型相关变量见下方「上游健康」一节。

> 对话标签取自 Claude 的 system prompt 工作目录 / Codex 的首条用户消息(跳过
> `<environment_context>` 一类注入块),**只存在内存里,不写进请求日志**;不需要可用 `MIXR_SESSION_LABEL=0` 关闭。

### 会话级 Key 与槽位覆盖

同一个渠道里有多把 Key(多账号)时,默认所有对话都用该渠道当前生效那把。想让**某一条对话**固定烧
另一个账号、或单独换掉某个槽位的落点,不必改渠道、也不影响别的对话:给这条会话配**覆盖**。

覆盖存在 `sessions.json` 的会话记录里(`routing: {keys, slots}`),只引用渠道内已有的 **Key ID**,
**不重复存 Key 明文**;空映射即继承全局。

- **Key 覆盖** `routing.keys`:`{渠道ID: KeyID}`。这条对话打到该渠道时用指定的账号。
- **槽位覆盖** `routing.slots`:`{槽名: {provider, model?, key_id?}}`。槽位表全局只有一份,
  覆盖按**槽名**命中:同名的槽位在不同会话里可以各指各的渠道、各用各的 Key —— 名字相同、
  来源不同,互不干扰。Claude 组固定五槽(`main` / `opus` / `sonnet` / `haiku` / `subagent`),
  Codex 组槽名自拟;一个覆盖限**单一渠道**,本轮不提供独立备池(要池化就在全局槽位表里配)。
- **省略字段时的落点**(覆盖是**这一槽整体替换**全局槽位,不是逐字段合并):
  - 不给 `model`:这一槽**不覆盖模型**,落点取所绑渠道自己的默认模型 ——
    Claude 渠道取模型列表首个(`models[0]`),Codex 渠道取渠道的 `model`。它**不是**"回落全局槽位
    那一档的模型";要与全局槽位用同一个模型,就得把那个模型名显式写进 `--model`。
  - 不给 `key_id`:先看这条会话的 `routing.keys[渠道]`(有就用它),没有才用渠道当前生效 Key
    (`active_key`)。也就是说 Key 覆盖与槽位覆盖是叠加的,而槽位级 `key_id` 更具体、优先。
- **优先级**(普通内容请求,压缩分流不变):普通槽位先看这条会话的槽位覆盖,再看全局槽位表;
  普通路由规则与手动渠道钉定保持原语义,不因会话覆盖改变。
- **继承与恢复**:条目不存在就是继承全局;`set-key --inherit` 与 `clear-slot` 都是删条目,
  删掉即恢复继承;`reset` 一次清空整条会话的覆盖。改动**从后续新请求生效**,
  在途请求持有开始处理时的配置快照,不会中途换 Key。
- **持久化**:与渠道库、路由表一起落盘,重启后仍在;显式配置过的会话不被空闲 TTL 剪掉,
  容量满时也不会静默丢掉配置(仍受会话数量上限约束)。
- **清理**:在控制台清空/删除这条会话时,它的覆盖一并删除(界面会确认);解绑渠道**不**自动清空覆盖。
- **Key 不可用时不降级**:覆盖里点名的 Key 被删除、停用、重复或为空时,这条会话返回 503
  `provider_key_unavailable_error`,不会悄悄改用渠道当前 Key 或池里的其他渠道;固定 Key 的请求也只在
  同一账号上重试,不改渠道的 `active_key`。

**同身份子请求的边界**:覆盖只适用于传来**同一会话身份**的请求。同一个对话里的子代理、`count_tokens`、
标题生成通常共享身份(见上一节的表),但一个传了不同 `session_id` 的子代理**不**自动继承——
它按自己的身份解析,没有覆盖就走全局配置。解释器用同一套解析,日志可附 `key_id` 与 `key_source`
(不含明文),旧的统计口径不变。

命令行(`./mixctl sessions --help` 是同一份说明):

```bash
KEY=cc:1f2e3d4c-5a6b-7c8d-9e0f-112233445566
./mixctl sessions config "$KEY"                    # 看这条会话的覆盖与版本
./mixctl sessions set-key "$KEY" pa k2             # 这条会话打到 pa 时用 Key k2
./mixctl sessions set-key "$KEY" pa --inherit      # 摘掉覆盖,回落全局 Key
./mixctl sessions set-slot "$KEY" haiku pb --model deepseek-v4-flash
./mixctl sessions clear-slot "$KEY" haiku          # 这一槽回落全局槽位
./mixctl sessions reset "$KEY" --yes               # 清空这条会话的全部覆盖
```

- **完整会话键**要带 `cc:` / `cx:` / `fp:` / `cxf:` 前缀(控制台「会话」页那一列的完整形态)。
  列表里的短 id 定位不到会话,子命令会直接拒绝,而不是猜一条来改。
- 命令行**不接受 Key 明文**:argv 会进 shell 历史、`ps` 输出和终端回滚。要加账号,
  先在控制台渠道弹窗里添加,再用它的 Key ID 绑定(`set-key` 只认 Key ID)。
- 每次写入都是**读-改-写**:GET 拿最新覆盖与版本 → 只改点名的那一项 → PUT 带回 `expected_revision`。
  版本对不上(别处刚改过)就报 `revision_conflict` 并**放弃本次写入**,不覆盖、不自动重试;
  其他失败按 `session_not_found`(404)、`invalid_routing`(400)、`write_failed`(500,服务端已回滚)分型。
  服务端校验的是**整份**会话覆盖:盘上有一处引用已删渠道或 Key,连"只改一项"的保存也会被拒,
  这时命令行会提示先 `mixctl sessions config` 定位、再 `mixctl sessions reset … --yes` 清空重配。
- 输出里不含 Key 明文。`--json` 给脚本用:成功 `{ok, session, action, changed, routing, revision}`,
  失败 `{ok:false, error:{code, message}}` 并返回退出码 1。
- 每次请求都有**有界超时**(默认 10 秒,可用环境变量 `MIXR_SESSION_CLI_TIMEOUT_MS` 调整):
  控制台卡住或响应中途断流时报 `request_timeout` / `request_failed` 并退出,不会一直挂着;
  超时只保证"命令会回来",**不保证没写进去** —— 报错文案里说清了这一点,请用 `config` 复核。

不带子命令时 `./mixctl sessions` 仍是原来的活跃对话列表(`会话` 与 `对话` 两列);列表末尾会**逐条**
列出完整会话键(带覆盖的标 `*`),子命令要的就是它 —— 新会话还没配覆盖,也得先从这里拿到键才能
`set-key`。

它只改这条会话的覆盖:**不**碰渠道的 `active_key`、**不**改客户端配置、也**不**切路由模式——
换账号与切客户端仍是 `switch` / `route` 的事。

## 上游健康(熔断 / 超时 / 取消收尾)

失败转移与冷却之外,代理对每个渠道再维护一层**熔断器**(参考 cc-switch 的 circuit breaker):

- **三段超时**,分别独立配置(默认值见下方「环境变量」一节;与旧版单一超时不同,
  三段现在默认不是一个数):
  `MIXR_FIRST_HEADER_TIMEOUT_MS` — 从发请求到收到响应头;超时即视为渠道故障,换下一个。
  `MIXR_STREAM_IDLE_TIMEOUT_MS` — 流式响应两次数据之间的最大间隔;上游发完头就装死时掐断,
  客户端不再无限干等。
  `MIXR_NONSTREAM_TOTAL_TIMEOUT_MS` — 非流式响应从收到头到 body 结束的总时限。
- **熔断器**:`MIXR_BREAKER_FAILURE_THRESHOLD`(默认 3)次连败(连不上/超时/5xx/429)把渠道
  打入 open,时长与冷却一致(`MIXR_COOLDOWN_SEC`);期满进入 half-open,放行**一个**探测请求,
  成功(`MIXR_BREAKER_RECOVERY_THRESHOLD`,默认 1 次)即闭合,失败立即重新 open。
  4xx 算 rejected:证明渠道连通,只进冷却、不计熔断失败。开路期间该渠道不参与挑选
  (全池都不可用时仍会兜底尝试,宁可重试也不死锁)。
- **错误分型**:请求日志新增 `err_class` 字段——`authentication`(401/403)、`rate_limit`(429)、
  `upstream_server`(5xx)、`upstream_request`(其余 4xx)、`timeout`、`econnrefused`/`econnreset` 等
  网络错误码、`network_error`、`cancelled`(客户端主动断开)。转移成功的请求也带首次失败的
  `err_class` + `failover` 标记(`err` 字段仍只记终态失败)。
- **客户端断开**(ESC 取消 / 进程退出):代理立刻掐掉在途的上游请求,不再烧无人接收的额度;
  该请求仍会落一条 `err_class: cancelled` 的日志(状态 499),且**不算**渠道失败。
- **只读健康视图**:`GET /api/health` 返回三段超时/重试/熔断配置,以及每个渠道的
  enabled/state/failures/lastOutcome/冷却截止/当前是否可选。
- 路由修正:default(默认)路由现在**尊重自己配置的策略**(以前无视策略一律轮转);
  加权池成员冷却恢复后会重新进入轮转(以前恢复的成员永远回不来);
  无头无 metadata 的 Codex chat 请求按 system+首条用户消息取指纹身份(以前全部坍缩成同一个匿名会话)。

已知限制:流式响应被掐断时只结束连接,**不补发**协议内 error 事件(客户端看到的是截断的 SSE);
`MIXR_MAX_ATTEMPTS` 封顶的是池内渠道数,转换重试(`MIXR_CONV_RETRIES`)在同一渠道内单独计。

## Claude 组渠道走 Responses(v3.3)

有些网关把模型只挂在 **Codex(Responses)型通道**上,Anthropic 的 `/v1/messages` 直接回
「不支持所选模型」(实测:anyrouter 的 `gpt-6-astra`)。这类模型以前只能在本机再挂一个转换代理,
现在给渠道标一个开关就行:

- 渠道 `wire_api: "responses"`(控制台编辑弹窗里选「Responses」)→ mixrouter 在**自己进程内**翻译:
  请求方向 `system→instructions`、`tool_use→function_call`、`tool_result→function_call_output`、
  图片→`input_image`、`max_tokens→max_output_tokens`;响应方向把 Responses 的 JSON/SSE 译回
  Anthropic 的 `message` / `message_start…message_stop`(明文 reasoning 保留为 thinking,usage 穿过翻译层)。
- **思考回放按实际出站模型选格式,不按渠道或客户端别名**:
  `gpt-6-astra` / `gpt-5.6-sol` 用 `summary:[{type:"summary_text",text}]`;
  DeepSeek 用 `content:[{type:"reasoning_text",text}]`。不能同时塞两种字段,也不能删除历史 thinking
  规避校验;`[1M]` 后缀不改变这个选择。同一会话从 DeepSeek 切到 Astra、再切回时逐请求选择,
  不需要清空或改写会话。新模型要先核实协议并补回归,未登记模型沿用原 content 格式。
- 图片两处都转:消息体里的图片,以及 **`tool_result` 里的图片**(截图类工具的结果就是这种形状)。
  带图的工具结果 `output` 用 `input_text`/`input_image` 内容数组,不带图的维持原来的纯字符串形状。
- 顺带按真实 Codex 客户端的样子补齐这类通道的形状要求:`include:["reasoning.encrypted_content"]`、
  非空 `prompt_cache_key`、`store:false`,UA 换成 `codex_cli_rs/…`。
- **同一渠道内自愈**:上游 5xx/429 且还没写出任何字节时,先轮换一代 `prompt_cache_key` 重试
  (这类网关按它做渠道亲和,坏渠道会被钉住一小时),次数(`MIXR_CONV_RETRIES`,默认 3)用完才换池里的下一个渠道。
- `count_tokens` 在这类上游没有对应端点,mixrouter 本地按请求体积估一个 `input_tokens` 回去。
- 其余行为不变:`[1M]` 后缀照剥、会话粘性照旧、响应仍带 `x-mixrouter-provider` 等标头。

## 思考强度(/effort)与可选工具参数

Claude Code 把用户选的强度放在请求的 `output_config.effort`(`low`…`max`)。代理按线路各自落地,
**每一档都要求生**:切了档而上游收到的请求一模一样,就等于这个开关是假的。

| 线路 | 落点 | 口径 |
| --- | --- | --- |
| `wire_api` 缺省(Anthropic 直通) | `output_config.effort` 原样带上 | 不解释、不改值,交给上游 |
| `wire_api: "responses"` | `reasoning: {effort}` | 只认 `low/medium/high/xhigh/max`;`NO_EFFORT_MODELS` 里登记过的模型**整字段不发**(实测基元律动的 `deepseek-flash` 带 `reasoning.effort` 回 400 `未知请求字段`) |
| `wire_api: "chat"` | 顶层 `reasoning_effort` | `xhigh` 在 chat 口径里没有这个值,**夹到 `high`**;认不出的值不发明默认档 |

`reasoning_effort` 的实测依据(2026-09-24):aitoken 的 `deepseek-flash` 带 `low/high/max` 全部 200,
且思考量真的随档位走(不带 2388 reasoning tokens、low 1266、high 1277、max 1417);基元律动的
`glm-5.3-flash` 收这个字段但量不动(那类模型自己决定想多久)——两种都不该 400,所以照发。
responses 线同理可测:`qwen3.8-flash` 的明文思考量随 `low→max` 单调涨(约 1.5k→7k 字符)。

`requests.jsonl` 里的 `effort` 字段记的是**真的发上去的那一档**(转换层报回来的),不是客户端想要的
那一档:两者的差正是「切了档却没效果」的案发现场。客户端没选、或该渠道收不了这个字段时,它是空的。

**可选工具参数**:两条转换线返回的工具调用会按本次工具 schema 清掉顶层非必填的空参数
(`""`、`null`、空数组、空对象及全空对象),保留必填字段、`false` 和 `0`;
不会把非法 JSON 参数强行当成合法对象。

## 返回归档(显式开启)

返回归档**默认关闭**,只有以 `MIXR_RESPONSE_ARCHIVE=on` 启动服务才开启。
默认目录为 `<MIXR_DATA_DIR>/logs/responses`,可用 `MIXR_RESPONSE_ARCHIVE_DIR` 指向另一个私有目录。
这与只记录白名单元数据的 `requests.jsonl` 不同:它会保存上游响应正文,需要时才启用。

- 每次 HTTP 上游尝试单独建目录,含 `raw-response.bin`、`metadata.json` 和可解析时的
  `returned-thinking.txt`。raw 保存响应体字节(已知凭据会替换),不包含 HTTP 头;
  不保存请求 prompt 或请求头。派生文本只提取上游实际返回的 thinking/reasoning 字段,
  Responses 的 summary 明确标为 summary,不代表未返回的内部推理。
- 目录权限 `0700`,文件 `0600`;已有根目录若不是私有普通目录则拒绝归档。
  raw 与 derived **分别最多 16MiB**,根目录最多 100 份归档;额度满后停止新增,
  **不自动删除旧档**。归档超限、积压或写盘失败只停止归档并报告错误,不阻断正常转发。
  元数据区分 complete、partial 和 archive_error,截断或未解析不冒充完整记录。
- 已知渠道 Key 和本次客户端凭据会被替换,但这是有限的凭据脱敏,
  **响应正文仍可能含其他敏感数据**(个人信息、业务内容或未登记的秘密)。
  不要把归档目录当成可公开日志;启用前确认必要性,分享前逐份检查。

## 运行期日志清理(responses 归档 / launchd.log)

`requests.jsonl` 走「请求日志与历史查询」那套**按 UTC 日轮转 + 归档判龄**,不归这里管;
但另外两类产物没人管就会无限增长,由 `lib/log-retention.js` 单独清理:

- `logs/responses/<id>/` —— 返回归档目录。一个目录就是一次上游尝试,**写完即定型**,
  按目录名里的毫秒时间戳判龄,不受目录内文件被补写刷新 mtime 的影响。
  这是占用的大头(实测本机 4000+ 个目录 / 1.1GB)。
- `logs/launchd.log` —— launchd 把服务的 stdout/stderr 重定向到这里,生命周期跨重启。
  按**行首 ISO 时间戳**逐行过滤,并用**原地 ftruncate 回写**而不是原子替换:
  launchd 在 spawn 时就把这个写 fd(O_APPEND)dup 给了子进程,rename 会让那个 fd
  留在一个被丢弃的旧 inode 上,之后服务端的 stdout 静默写进一个看不见的文件。

默认保留 2 天(`MIXR_LOG_RETAIN_DAYS`,设 `0` 关闭)。服务启动即清一次(处理停机期间
攒下的旧日志),之后每 `MIXR_LOG_SWEEP_MS`(默认 6 小时)清一次。也可以手动:

```bash
./mixctl gc            # 预览:只报数,不动盘
./mixctl gc --apply    # 真删
./mixctl gc 7 --apply  # 按 7 天保留
```

服务内定时器与 `mixctl gc` 共用同一份逻辑,靠 `logs/.retention.lock` 串行 ——
服务在跑时执行本命令也安全(并发只会让其中一方本轮跳过)。

单轮最多删 2000 个归档目录:一次几万目录的积压会让单次删除循环把**服务进程的事件循环**
占住十几秒,而请求正走在这个进程上。撞到上限时调度器改用 30 秒短周期追赶,清完回到常规周期。

## Codex 走代理(v3.1)

Codex 只说 `/v1/responses`(0.153 起 `wire_api = "chat"` 已被上游客户端移除),所以代理做两件事:

- **`wire_api=responses` 的渠道**:请求原样转发,只替换模型名;响应(流式/非流式)整包透传。
- **`wire_api=chat` 的渠道**(只开 `/v1/chat/completions` 的网关,如 GLM 系):
  代理现场翻译协议。请求方向 `instructions→system`、`developer→system`、
  `function_call→assistant.tool_calls`、`function_call_output→role:tool`、`reasoning` item 丢弃、
  工具定义从 responses 顶层字段包成 chat 的 `function` 包装,并自动加
  `stream_options.include_usage`(统计要 usage);响应方向把 chat SSE 译回 responses SSE——
  **首个文本 delta 之前先发 `response.output_item.added`**(否则 Codex 报
  `OutputTextDelta without active item`,这是本机独立代理时代踩过的坑),工具调用整包下发 `function_call` item。
- 图片:`input_image` 默认转成 chat 的 `image_url`;纯文本网关可在渠道上开
  **纯文本渠道(丢弃图片)**,代理会把它换成一句说明而不是让上游 400。
- `/v1/chat/completions` 端点也开着:chat 协议的客户端能直接用 chat 协议渠道;
  若路由命中的全是 responses 协议渠道,会明确回 `wire_api_mismatch_error`,不做静默降级。

## 路由规则

- 匹配 = 请求模型名的**子串**(逗号分隔多个,大小写不敏感);`priority` 数值大的先匹配,
  同优先级按数组顺序,首个启用且满足 `when` 的规则生效;都不命中走默认路由。
- **`app`** = 这条规则只对哪一组生效:`claude`(Anthropic 端点)/ `codex`(OpenAI 端点)/ 留空 = 两组通用。
  没写 `app` 的规则,若整条只绑了另一组渠道,那组请求会**跳过它继续往下匹配**(不会被一条 Claude 规则挡住);
  显式写了 `app` 的规则则严格只在自己那组生效。
- 目标可以是**单一渠道**(`provider`),也可以是**渠道池**(`pool`);池成员写成字符串即用规则的目标模型,
  写成对象可各自指定目标模型与权重:`[{"provider":"p1","model":"claude-opus-5","weight":2},{"provider":"p2"}]`。
  Codex 渠道自带模型名(`provider.model`),池成员/规则没写目标模型时就用它。
- `when` 附加匹配条件(**全部**满足才命中,均为子串):`session`(会话 id)、`ua`(客户端 UA)、
  `token`(客户端带来的凭据)、`body`(请求体内容)。例:给某几个对话开小灶,或让不同工具走不同渠道。
- **压缩模型单独设置**：控制台「路由 → 压缩模型」选择渠道、模型及该渠道的 Key，一次同步两条压缩规则，替换旧备池，不修改主模型和普通路由。Key 默认「跟随渠道当前 Key」；固定选择按 `key_id` 绑定，只用于压缩请求，不切换渠道的 `active_key`。Key 删除、停用或不可用时返回 503 `provider_key_unavailable_error`，不偷偷换用当前 Key；固定 Key 暂不支持渠道池。下拉框仅显示标签与 ID，不显示密钥。旧服务不支持 Key 选择时控件禁用并提示更新，防止页面报成功但服务端没保存。识别压缩时只读最后一条 user 消息的直接文本块：必须以发行版 CLI 的压缩固定前导开头，并包含摘要模板；system、历史消息、工具结果或仅仅引用特征短语的编程任务都不算。当前判据核过 CLI 2.1.282 的发行代码和离线反例，未抓真实压缩请求包；CLI 更新后需重新核对。
- **压缩上下文窗口**：控制台「路由 → 压缩上下文窗口」可选用户全局、项目或项目本地层；填写项目绝对路径后才会核对项目覆盖，未填写会明确标为「项目未检查」。若所选层被覆盖，保存前后都提示「保存本层不会改变该项目的有效磁盘值」；「编辑覆盖层」只切换并读取覆盖层，不自动写入。允许 `auto`（只删除所选层的 `autoCompactWindow` 键）或 100k–1M token。全局只改全局，不同步项目；先核版本再备份和原子写入。外部并发写入有极小的检查—替换竞争窗，备份不是文件锁。环境变量 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`、托管策略和 `--settings` 可能覆盖这里；控件无法清除环境覆盖。外部保存不会热更新现有会话，项目层设置需新开会话，或退出后在该项目目录用 `claude --continue` 继续。会话内 `/autocompact <值>` 写用户层，仍可能被项目层或环境覆盖；新会话用 `/autocompact` 核对来源与模型上限，不能把磁盘保存成功当成旧会话已切换。
- **普通 `when.body` 内容分流**仍按当前请求的 system/instructions + 最后一条消息做子串匹配，不扫历史；压缩规则使用上一条更严格的专用判据。内容分流命中的请求不参与会话粘性。

- 目标模型留空 = 透传请求模型;带 `[1M]` 后缀 = 自动剥离并附加
  `anthropic-beta: context-1m-2025-08-07` 头(仅 Claude 通路)。
- 渠道可配自定义 UA(优先级:渠道 UA > 客户端 UA > 兜底);
  Claude 通路客户端未带 UA 时兜底 `claude-cli/…`,Codex 通路兜底 `codex_cli_rs/…`
  (agentrouter 一类网关校验 UA 形态,裸 curl 会 401)。

## 只读路由诊断(explain / routing preview)

"这条请求会走哪条规则、落到哪个渠道、为什么"——`mixctl explain` 与 `POST /api/routing/preview`
回答这一问题,二者共用同一份解释器,输出同构。它**复用真实 resolver**(`createResolver` 的 trace 回调),
不另写一套匹配算法,所以不会出现"预览说一套、实跑另一套"。

```bash
./mixctl explain claude claude-opus-5                      # 自然语言摘要
./mixctl explain codex gpt-5 --kind chat/completions       # 指定端点类型
./mixctl explain claude claude-opus-5 --session cc:完整会话键  # 让预览带上已有粘性/钉定
./mixctl explain claude claude-opus-5 --json               # 结构化输出,失败时也输出可解析对象且 exit 1
./mixctl explain --input body.json                         # 输入对象从文件读;文件名写 - 则读 stdin
echo '{"app":"claude","model":"m","context":{"bodyText":"…"}}' | ./mixctl explain --input -
```

`--input` 与位置参数、`--kind`、`--session` 互斥;两种形态都不接受在 argv 里明文写凭据
(客户端 token 只属于请求体,不属于命令行——`ps` 能看到别人的 argv)。

**边界(这三点最容易被误读)**

- **只解释当前快照,不是承诺**。首选渠道是"此刻这条请求会落到哪",不保证上游成功,也不代表重试之后的落点。
  `model` 为空表示透传请求模型,不是最终 wire 模型。`random` 策略在多个可选成员时**只给候选、不预测**
  (预览不取随机数);`round_robin`/`weighted` 给的是"当前游标/余量下的下一位",预览**不消耗**它们。
- **零副作用**。不写日志、不建会话、不动冷却或熔断计数、不发上游请求、不改槽位与游标。
  已有会话粘性与 `least_used` 计数都在**副本**上按真实的 TTL/容量淘汰规则重算,原会话表一个字节不动。
- **不回显敏感内容**。渠道字段走白名单(`id/name/model/models/wire_api/ua/enabled/slots`),
  `base_url`、`api_key`、`keys`、`active_key`、请求头原文一律不出现在结果里;输入的 token/bodyText
  只回显"有没有"与长度。`when.token` 只回显 `{present,len}`(它是匹配凭据的子串,原文可能就是你的一段 Key)。
  各类展示数组有长度上限,触顶会在 `warnings` 与 `limits.arrays` 里注明**省略了多少**,不静默截断,
  也不会用全空数组冒充"已经脱敏"。

错误分型与实跑对齐:`provider_disabled` / `wire_api_mismatch` / `no_route` 三个码分别映射到实跑
`protoError` 的 `provider_disabled_error` / `wire_api_mismatch_error` / `no_route_error`。
`bad_app` / `bad_model` / `kind_app_mismatch` 是**预览专有**码,实跑里构造不出对应路径,故不加 `_error` 后缀
(硬造后缀等于假装对齐)。失败结果同样带 `warnings` 与 `limits`,不会因为 `ok:false` 就把诊断信息丢掉。

`POST /api/routing/preview` 与其它控制台 API 走同一道闸门:JSON 对象校验、体积上限、跨站检查;
请用 POST 携带上下文。它**不读** `/api/state`、不列/剪枝/保存会话、不写日志、不访问上游。

## 导入渠道(待用户确认后再执行)

```bash
node ./scripts/import-ccswitch.js ~/cc-switch-backup-20260801-002805/cc-switch.db
```

导入 claude / codex 两组渠道(自动去重、剔除客户端自引用与无 key 条目;key 已失效的
AgentRouter copy 默认停用)。providers.json 含明文 key,权限 0600,已被 .gitignore 排除。

## 受控并发与离线故障注入

`node scripts/diagnose-upstream.js` **默认离线**,也可显式选择 `--mode offline`:
启动真实临时 mixrouter,上游只连接本地故障桩,不读取真实渠道配置或 Key。
离线模式用于复现重试、失败转移与超时行为;可选的 `--mode provider` 会连接所选真实渠道,
必须先取得账号使用授权并明确确认,两种模式的边界和限额不同。

```bash
node scripts/diagnose-upstream.js --help
node scripts/diagnose-upstream.js --scenario mixed --concurrency 2 --requests 8
node scripts/diagnose-upstream.js --scenario first-byte --duration-ms 5000 --timeout-ms 2500
```

可选 `--scenario mixed|success|429|500|first-byte|idle|deadline|401`;
报告以 JSON 输出。`mixed` 混合本地故障,单一场景便于定位响应头、流空闲和总截止超时。

| 参数 | 默认 | 硬上限 |
| --- | --- | --- |
| `--concurrency` | 2 | 8 |
| `--requests` | 8 | 100 |
| `--duration-ms` | 5000 | 30000 |
| `--timeout-ms` | 2500 | 5000 |

总请求数指客户端请求,每条最多两次本地上游调用。时长同时约束发送窗口与在途请求;
另有启动 5 秒、取证 2 秒、清理 1.5 秒上限,不是只停发请求却把挂起连接留在后台。
离线结果只说明该次本地故障场景,不能外推到真实上游的可用性。

### 单渠道限量诊断(显式确认)

渠道模式会产生费用、可能触发限流。**`--confirm-run` 是执行确认,不等于取得账号使用授权**。
仅在获得授权并确认调用预算后,把下面的路径、渠道 ID 和请求数替换成实际值:

```text
MIXR_DATA_DIR=/absolute/path node scripts/diagnose-upstream.js --mode provider --provider ID --requests N --confirm-run [--model NAME]
```

- 必须显式指定 `--mode provider`、`--provider`、`--requests`、`--confirm-run`,
  并设置绝对路径 `MIXR_DATA_DIR`。只读取该目录的 `providers.json`,只调用指定的一个启用渠道;
  不接受命令行 URL 或 Key,不自动选其他渠道、不扫描,不读取模型列表。
- 凭据使用该渠道当前 `api_key`,模型依次取 `--model`、渠道 `model` 或 `models` 首项;
  无已知模型就拒绝。沿用配置协议、`direct` 和出站 transport,不是整套路由/会话/失败转移测试。
- 只发送 `ping`,messages/chat 的 `max_tokens=1`,Responses 的 `max_output_tokens=16`。
  不重试、不跟随重定向;单次响应读取超过 1MiB 即停止,不保存或输出响应正文。
- JSON 报告给出实际请求数、状态分布、p50/p95/max 延迟、峰值并发、固定错误分类、超时和取消;
  不输出 Key、URL 或原始网络错误。有限样本不代表上游长期吞吐或稳定性,低输出上限也不承诺零费用。

| 渠道模式参数 | 默认 | 硬上限 |
| --- | --- | --- |
| `--concurrency` | 1 | 4 |
| `--requests` | 必须显式指定 | 20 |
| `--duration-ms` | 5000 | 30000 |
| `--timeout-ms` | 3000 | 5000 |

时长到点同时停止发送并取消在途请求,子进程拥有并清理连接池;另有进程启动 5 秒与清理 0.5 秒余量。
实现已用临时配置与本地 mock 验证,**未实际测试真实上游**,没有使用真实账号取得性能结论。

## 已验证

- **自动化测试**（`npm test` → `scripts/run-tests.js`，Node ≥ 18）：
  下面这组是**合并前**（2026-09-29）那批改动在主分支上的结果，不代表本次两侧合入后的现状：
  2026-09-29 本轮整合在 Node v24.18.0 全量 1051/1051 通过;Node v22.23.2 受影响范围 348/348、
  Node v18.20.8 新增集成 148/148 与日志接线 16/16 通过,离线验收 18/18 通过。
  Node 18/22 本轮运行的是上述范围,不将其写成全量矩阵通过。
  此后分槽统计 UI 的定向测试 48/48 通过,隔离浏览器 390px/1280px 展示通过;
  Node24 两个诊断测试文件 10/10 通过,均为隔离本地场景,未使用真实账号。
  这些后续结果单列,未加到前述全量测试数量。
  CI 配置 Node 18/22/24 矩阵，Release 也先跑测试与离线验收。
  **本次两侧合入后的实际运行结果另行记录，见 [`docs/changes/2026-10-16.md`](docs/changes/2026-10-16.md)。**
  - 纯函数:模型改写与 `[1M]` beta 头合并、header 消洗、SSE/JSON usage 抽取(三种协议)、key 脱敏、
    TOML 转义、路由解析(优先级/停用/默认兜底/分组)、会话身份识别(Claude 三级 + Codex 四级)、
    `when` 条件、规则归一化、UA 优先级、responses⇄chat 请求翻译、`chatJsonToResponses`。
  - 配置切换(夹具经环境变量重定向):claude 组保留 settings.json 其余键 + 自动备份 + 0600;
    codex 组 mixr-* section 幂等替换、用户自定义 section 一字不动、live 漂移比对;两种路由模式的写入与识别。
  - 代理全链路(mock 上游 + 临时端口):Claude 非流式/流式转发、模型改写、鉴权头、UA 兜底、count_tokens、
    503 分型(no_route_error / provider_disabled_error)、413 超限体面拒绝、base_url 保存校验、
    日志过滤(分组/渠道/模型/会话/状态)与 /api/stats 聚合一致性、控制台 CRUD 与 key 不出网掩码。
  - 会话分发 v3:池的四种策略(轮询逐对话分流、加权 3:1 比例、最少会话优先)、会话粘性、
    池成员独立目标模型、失败转移(连不上 / 5xx)与重绑、冷却与全冷却兜底、手动钉定压过策略、
    `priority` 与 `when.session/ua/token`、default 配池、会话 API(列表/改绑/解绑)、
    向后兼容老格式规则、密钥不出现在会话数据里。
  - **Claude 组走 Responses v3.3**:Anthropic→Responses 请求映射(system/工具/图片/tool_use/tool_result)、
    Responses→Anthropic 响应映射与 tool_use 收尾、SSE 事件序列翻译、上游整包 JSON 时摊成 Anthropic SSE、
    `count_tokens` 本地估算、上游 5xx 时轮换 `prompt_cache_key` 重试、渠道 API 的 wire_api 校验。
    思考回放另用严格 mock 复现 `input[38].summary` 缺失与双字段冲突;同一渠道、同一会话在
    DeepSeek→Astra→Sol→DeepSeek 间切换,覆盖 main/subagent 两槽及流式/非流式;
    JSON/SSE 返回的 thinking+tool_use 也走完整回放。断言历史不删改、合法请求一次通过,
    并随 `npm test` / CI / Release 必跑。
  - **补丁生效核对**:`mixctl status` 对比服务启动时与磁盘当前源码的 SHA-256;
    已加载/旧进程/无法核对三态分别验,配置与会话变化不误报,不自动重启服务。
  - **Claude 组走 Chat Completions**(`test/wire-chat.test.js`):转换层纯函数
    (system 进首条、`tool_use→tool_calls`、`tool_result→role:tool`、`[1M]` 后缀不发给上游、
    顶层图片转 `image_url` data URI、`reasoning_content→thinking`、工具参数攒齐再物化、
    工具选择 `none`/`any` 的映射、`tool_result` 里的 `tool_reference` 降级为工具名),
    非流/流式两条终态纪律(没有终态不得补 `message_stop`)、上游 200 里夹带的裸 JSON 错误体与
    HTML 错误页在提交前被认出;接线侧另用临时端口验 `messages` 一进一出、SSE 事件序列、
    `count_tokens` 本地估算不打上游、渠道 API 接受 `wire_api: chat` 并在 `/api/state` 可见。
    (`tool_result` 里的图片由 `anthropicToChat` 提成一条独立 user 消息,这条分支目前**没有**
    单独的回归用例。)
  - **Codex 通路 v3.1**:responses 直通(路径/鉴权/UA/会话 id 透传/usage)、responses→chat 翻译
    (请求形状、SSE 事件顺序、工具调用翻译、usage 穿过翻译层)、chat 端点直通与 `wire_api_mismatch_error`、
    Codex 池会话粘性、失败转移、OpenAI 形状错误体、分组规则互不干扰、Codex 会话只能绑 Codex 组渠道、
    日志按分组过滤、`/v1/models` 与 HEAD 探活。
  - **上游健康**:熔断器全生命周期单元(闭→开→半开→探测成功闭合/失败重开、代际守卫——迟到的
    旧请求成功不能关上新开的熔断器、4xx rejected 清零失败计数、取消不计数)、错误分型、
    首字节超时转移、流式空闲超时与非流式总超时掐断收尾(客户端不再挂死)、客户端中途断开掐上游
    +cancelled 日志、4xx 进冷却且分型、default 路由策略生效、加权池冷却恢复重进轮转、
    熔断开路后清掉冷却也不再选中、/api/health 视图、全池失败 502 状态如实落盘。
  - **主链 + 子代理双路 v3.5**:同一会话连打五个槽别名——主链四槽全部走 Anthropic 上游并带
    `[1M]` beta 头、子代理槽自动走 Responses 转换(补齐 `include/prompt_cache_key`),
    两路 SSE 都收到完整收尾(`message_stop` / `response.completed`);每路用的都是自己渠道的 Key
    (客户端送 `PROXY_MANAGED` 顶不掉),换子代理来源后主链与客户端别名一字不动;
    子进程冷启动重载槽位表得到同样的两路落点、且不重写客户端配置。
  - **出站代理**:CONNECT 隧道(明文与 TLS 两条路径、`Proxy-Authorization`、连接复用)、
    代理拒连与代理进程消失时报错而非静默直连。
  - **出站连接复用(v3.5.3)**:直连上游也复用连接——`globalAgent.keepAlive` 在 Node 18 上是
    `false`(CI 矩阵跑的那一版),此前每次转发都要重做 TCP + TLS 握手。三条回归分别钉住:
    连发 4 次只建 1 条连接、空闲连接能在阈值内自行退场、**在途的流式静默不被空闲超时误杀**
    (最后一条防的是"用 Agent 的 `timeout` 选项"那个会掐断 SSE 的错解法)。
  - **离线验收** (`npm run smoke`,不在 `npm test` 里,单独跑):起临时实例
    跑真实一进一出,零 Key、不出网、不占 8787/8788;它自己的隔离与清理由
    `test/smoke-offline.test.js` 单测钉住(子进程环境不带调用方 `MIXR_*` 残值、端口内核分配、
    mock 三种协议形状、端口归属硬闸门、临时目录清理)。
- **真机端到端**(2026-09-10,真实 `claude` CLI 2.1.267 打本地 mock 上游,零成本):
  三个独立对话分别落到三个渠道的三个不同 key;`--continue` 续聊保持同一会话 id 与原渠道;
  手动改绑后下一个请求立即改道。
- **真机端到端**(2026-09-13,真实 anyrouter `gpt-6-astra`,该模型只在 Codex 型通道上):
  Claude 组渠道标 `wire_api: responses` 后,非流式、流式、以及工具调用(模型回 `tool_use`,
  `stop_reason: tool_use`)全部走通,主/副槽位实测 200——本机原先那个 18700 转换代理已退役。
- **真机端到端**(2026-09-11,真实 `codex` CLI 0.154.0 打本地 mock 上游,零成本):
  两个 `codex exec` 对话分别落到两个 responses 渠道;`codex exec resume --last` 续聊保持同一
  session id 与原渠道(sticky);`-m glm-5.3-flash` 命中 chat 协议渠道,代理翻译后 Codex 正常收流
  (token 计数与 usage 对得上),请求/用量照常进日志与会话统计。

## 开发

```bash
npm test                 # node scripts/run-tests.js(隔离入口,本地/CI/Release 共用)
npm run smoke            # node scripts/smoke-offline.js
```

- `npm test` 走 `scripts/run-tests.js`:它把 `HOME`、运行时数据、客户端配置、图片目录与
  `TMPDIR`/`TMP`/`TEMP` 统一重定向到临时目录后再跑整套 `test/*.test.js`,并根据当前 Node
  能力决定要不要传 `--test-timeout`(Node 18 没有这个 flag,自动不传),整套另有硬截止。
  单个文件可用 `npm test -- test/codex.test.js`，同样经过隔离入口。
  直接 `node --test` 会跳过这层隔离与总时限。
- 测试不依赖任何安装步骤(零依赖),运行时数据经 `MIXR_DATA_DIR`、
  `MIXR_CLAUDE_SETTINGS`、`MIXR_CODEX_CONFIG`、`MIXR_ZCODE_CONFIG` 环境变量重定向到临时目录，**永不触碰真实配置**。
- `mixrouter.js` 被 require 时不自动起服务、不注册异常兜底(便于测试);直接 `node mixrouter.js` 才进入常驻模式。
  控制台实现位于 `lib/http/console.js`，通过显式依赖接入；渠道、路由、槽位与会话仍读取当前状态，
  整份配置替换不需要重新创建 handler。写入失败回滚和备份预警仍由同一请求处理路径负责。
- **源码修改不热加载**:改完 `mixrouter.js` / `lib/**/*.js` 后先跑 `npm test`,待在途请求结束再
  `./mixctl restart`,最后 `./mixctl status` 必须显示「已加载当前源码」。状态命令比较服务启动时
  `/api/state.code_revision` 与磁盘 SHA-256;不一致或无法核对时退出码为 1,不能拿 `/healthz` 的 200
  当作补丁生效证据。槽位/渠道/会话等运行时配置不计入源码指纹,无需因此重启;不会自动打断活跃会话。
- 改完 UI 记得确认控制台还能开:`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8788/`。
- **离线验收**(换机器、换 Node 大版本、合入前后建议先跑这一条):

  ```bash
  npm run smoke                       # 退出码 0 = 全绿
  node scripts/smoke-offline.js       # 等价,直接跑脚本
  ```

  它起一个**临时实例**跑一进一出的真流量:端口由内核分配(显式断言不落在 8787/8788),
  上游是本进程内的 mock(不出网、不花上游钱),`HOME` 与 `MIXR_DATA_DIR` 都指向临时目录,
  `MIXR_VISION_HELPER` 指向一个**故意不存在**的路径——所以它不要求你有任何真实渠道 Key,
  也不要求作者本机那套可选外壳工具。临时目录取自 `TMPDIR`,所以在 `npm test` 那套重定向过的
  环境里再跑一遍也照样隔离。
  它**不读也不监视**你的真实 `~/.claude` / `~/.codex`:那是运行中本来就会被改写的文件,
  拿它的 mtime 判断"有没有污染"只会误报。防污染靠严格的环境隔离,外加临时 `HOME` 里一份
  哨兵客户端配置——跑完比对哨兵内容,证明这条路径确实没被触发。
  **端口归属是先于所有业务请求的硬闸门**:起完之后先比对 `/api/state` 报的 pid 与本次拉起的
  子进程 pid(以及服务自报的两个端口),对不上就立刻整轮中止、一个业务请求都不发——端口在内核
  分配到子进程 bind 之间有被抢走的窗口,若那个口上跑的是你自己的实例,继续发请求就会打到真渠道上。
  其余验收点:代理口 `/healthz`、`/api/state` 不出现原始 Key、Anthropic 直通与
  `wire_api=responses` / `wire_api=chat` 两条翻译线各一进一出(含 SSE 终态)、`/v1/responses`
  一进一出、`/v1/models` 与 HEAD 探活、
  请求日志确实落在临时数据目录、哨兵配置原样未动。
  子进程、监听、临时目录都在 `finally` 里清掉(先 SIGTERM,5s 不退再 SIGKILL),每步清理都带
  截止时间;**清理失败会记成一条 FAIL 并让退出码非 0**——收不干净却打 PASS 比不清理更误导。
  完整的隔离层次、验收清单与可选依赖边界见 **[`docs/offline-run-and-acceptance.md`](docs/offline-run-and-acceptance.md)**。
- 发版:推 `v*` tag → Release 工作流先跑 `npm test` 和 `npm run smoke`,均通过后打源码包并创建 GitHub Release。

### 环境变量

服务的每个可调项都能用环境变量覆盖,测试与验收脚本正是靠这套把落点挪进临时目录。
**路径类与端口类都在 `mixrouter.js` 模块顶层读取**——必须在 `require()` **之前**设好,
require 之后再改不生效。

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `MIXROUTER_PORT` / `MIXUI_PORT` | 8787 / 8788 | 代理口 / 控制台口 |
| `MIXROUTER_ALT_PORTS` | 空 | 逗号分隔,在这些端口上也服务同一个代理(接管写死了旧端口的客户端) |
| `MIXR_DATA_DIR` | 仓库根 | providers / routes / slots / sessions / logs 的总目录 |
| `MIXR_LOG_RETENTION_DAYS` | 30 | 新请求日志归档保留天数(0–36500);`0` 永久保留,按UTC日界清理,旧 `.old` 不清理 |
| `MIXR_LOG_COMPRESS` | 关 | 仅 `on` 启用新请求日志归档 gzip 压缩,旧 `.old` 不压缩 |
| `MIXR_LOG_RETAIN_DAYS` / `MIXR_LOG_SWEEP_MS` | 2 / 21600000 | **responses 归档目录与 launchd.log** 的保留天数与清理周期(`0`/`0` 分别表示关闭清理、关闭定时器)。与上面 `MIXR_LOG_RETENTION_DAYS` 管的**不是同一批文件**,见「运行期日志清理」 |
| `MIXR_CLAUDE_SETTINGS` | `~/.claude/settings.json` | Claude Code 客户端配置 |
| `MIXR_CODEX_CONFIG` | `~/.codex/config.toml` | Codex 客户端配置 |
| `MIXR_ZCODE_CONFIG` | `~/.zcode/v2/config.json` | ZCode 客户端配置 |
| `MIXR_IMAGE_INBOX` | `~/.claude/vision-inbox` | 识图中继的图片落盘目录(保留 3 天);目录按 `0700` 创建、图片 `0600` |
| `MIXR_VISION_HELPER` | `~/.claude/bin/grok-vision` | **可选外部依赖**:一个**可执行工具的文件路径**(支持 `~/` 前缀),不是任意 shell 片段。只有它确实存在且可执行时,指路文本才会给出该命令的调用指令;否则告诉模型"本机未配置识图工具" |
| `MIXR_IMAGE_RELAY` | 开 | `off` 关掉识图中继 |
| `MIXR_RESPONSE_ARCHIVE` | 关 | 仅 `on` 显式开启上游响应正文归档;存在敏感数据边界,见「返回归档」 |
| `MIXR_RESPONSE_ARCHIVE_DIR` | `<MIXR_DATA_DIR>/logs/responses` | 返回归档私有目录;每份 raw/derived 各16MiB,最多100份,满停不自动删 |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | 未设 | Claude Code 的压缩窗口环境覆盖;优先于磁盘 `autoCompactWindow`,窗口面板不修改它 |
| `MIXR_UPSTREAM_PROXY` / `MIXR_UPSTREAM_PROXY_BYPASS` | 空 | 出站 HTTP CONNECT 隧道;环回地址永不隧道,bypass 是逗号分隔的域名白名单。**单个渠道想永远直连**(国内站点不必绕出境)就在 providers.json 里标 `direct: true`,它压过本变量,见「渠道的出站直连」与「已知环境坑」 |
| `MIXR_UPSTREAM_IDLE_MS` | 5000 | 出站空闲连接的回收阈值(只对**空闲** socket 计时,在途请求与流式静默不受影响)。**`0` = 关掉空闲计时**,不是"立刻回收"——`socket.setTimeout(0)` 在 Node 里是关闭超时,空闲连接会一直留到被复用或进程退出 |
| `MIXR_BODY_LIMIT_MB` | 64 | 请求体上限 |
| `MIXR_TOTAL_DEADLINE_MS` | 240000 | 端到端总预算(随请求体放大,见「上游健康」) |
| `MIXR_FIRST_HEADER_TIMEOUT_MS` | 120000 | 等上游响应头 |
| `MIXR_STREAM_FIRST_HEADER_TIMEOUT_MS` | 60000 | 恒流式形状的等响应头预算 |
| `MIXR_STREAM_IDLE_TIMEOUT_MS` | 90000 | 流式两字节之间的最大间隔 |
| `MIXR_NONSTREAM_TOTAL_TIMEOUT_MS` | 180000 | 非流式响应从头到 body 结束 |
| `MIXR_SSE_KEEPALIVE_MS` | 15000 | 已提交给客户端的流补 SSE 注释的间隔,`0` 关掉 |
| `MIXR_COOLDOWN_SEC` | 60 | 429/5xx 打冷板凳的时长 |
| `MIXR_MAX_ATTEMPTS` / `MIXR_CONV_RETRIES` | 3 / 3 | 池内候选渠道数 / 同渠道内换 `prompt_cache_key` 重试次数 |
| `MIXR_BREAKER_FAILURE_THRESHOLD` / `MIXR_BREAKER_RECOVERY_THRESHOLD` | 3 / 1 | 熔断器连败阈值 / 半开探测成功次数 |
| `MIXR_SESSION_TTL_MIN` / `MIXR_SESSION_MAX` | 720 / 1000 | 会话绑定空闲失效时间(分钟)/ 会话表上限 |
| `MIXR_SESSION_LABEL` | 开 | `0` 关掉会话标签采集(标签只在内存,不写请求日志) |

## Roadmap

- [x] [v2.1.x 稳定性](https://github.com/yange0793-dot/mixrouter/milestone/1) — v2.1.1 已发:413 体面拒绝、base_url 校验、503 分型
- [x] [v2.2 路由与可观测性](https://github.com/yange0793-dot/mixrouter/milestone/2) — v2.2.0 已发:日志过滤 + /api/stats 聚合、控制台 UI 对齐 cc-switch
- [x] **v3.0 会话级渠道分发** — 同一 Agent 的多对话走不同渠道 key:会话身份识别、
  渠道池四策略 + 会话粘性、失败转移与冷却、priority/when 路由条件、会话视图与手动改绑
- [x] [v3.1 Codex 组走代理](https://github.com/yange0793-dot/mixrouter/issues/5) — OpenAI 端点
  (`/v1/responses`、`/v1/chat/completions`)、Codex 会话粘性、responses⇄chat 协议翻译、一键路由模式
- [x] **v3.3 Claude 组渠道走 Responses** — 渠道标 `wire_api: responses`,Claude Code 直接吃只挂
  Codex 型通道的模型(如 anyrouter `gpt-6-astra`);进程内双向转换 + 同渠道 key 轮换重试,免本地转换代理
- [x] **v3.4 上游健康** — 三段超时(首字节/流式空闲/非流式总)、熔断器(阈值/半开探测/代际守卫)、
  错误分型 err_class、客户端断开掐上游+cancelled 日志、/api/health 视图、default 策略与加权池恢复修正
  (本分支 `fix/upstream-lifecycle-health`,未发版)
- [x] **v3.5 主链 + 子代理双路** — `/api/claude/split` 与 `mixctl split`:主链四槽统一绑定、
  子代理独立换来源且不影响主链与客户端配置;两路各用各的 Key;`MIXR_UPSTREAM_PROXY` 出站 CONNECT 隧道
- [x] **v3.6.0**(2026-10-07 发版)—— 把 2026-09-19~30 之间**压在 main 上但一直没有版本号**的一整批
  改动正式收口,外加本版新增:
  - **备份与还原**:`mixctl backups`(清点/`--diff` 逐份差异预览)、`mixctl restore`(默认只预览,
    `--yes` 才写,恢复前另存安全备份);备份池轮换在删除**发生之前**预警,三扇切换门与三条渠道库
    写路径都把预警随响应体带回面板
  - **落盘一致性**:三条写路径统一成"先落盘、成功了再提交内存"(此前落盘失败会回 500 而内存已改,
    而读内存的正是转发);原子写收敛到 `lib/atomic-write.js`
  - **按会话的独立 Key 与模型槽位**覆盖(`/api/sessions/:key/routing`)
  - **历史日志查询**:`/api/logs` 与 `/api/stats` 支持 `--history` 游标分页,磁盘范围与会话内存窗口显式区分
  - **OpenAI 双协议桥接**、日志轮转(UTC 日界 / 5MiB,可选 gzip)、`/api/metrics` Prometheus 端点
  - **运行期日志清理(本版新增)** —— `responses` 归档目录与 `launchd.log` 此前**没人管**
    (实测积到 4400+ 个目录 / 1.0GB 且仍在增长),新增 `mixctl gc` 与服务内定时清理,
    默认保留 2 天;详见「运行期日志清理」一节
  - **代码收敛**:两条协议翻译线的同构分支合成一处表驱动、游标错误码映射归位到抛出它的模块、
    渠道库回包尾巴收成一个 helper
- [x] **v3.3+ Claude 组渠道走 Chat Completions**(原列为「反向补齐」,已实现,详见
  「Claude 组渠道走 Responses」一节):渠道标 `wire_api: chat` 时由 `lib/wire-chat.js`
  进程内把 Anthropic 请求翻成 chat、响应/SSE 翻回来,消费方不必再挂本地转换代理
- [x] **备份保留池轮换时当场提示**(原列的措辞是「超限时主动提示」)——`lib/backup/pool-watch.js`
  在删除**发生之前**算出这一次会被顶掉哪几份,`backupFile` 经 `onWarn` 报出。起初只接进
  `console.warn`(服务端日志),2026-09-26 补上控制台这条通道:`/api/switch/:id` 与
  `/api/router/:app` 把预警随响应体带回去,面板并进同一条提示、用 warn 样式显示。
  仍**不做**的:在删除之前停下来等你另存(见下面「计划中」)
- [x] **渠道库(providers.json)自己也有备份** —— 在此之前,它是全仓唯一"会被改写、
  却没有任何备份"的活文件,而它是唯一装**全部渠道明文 key** 的那一个。客户端配置每次改写前
  都留一份,`lib/backup/targets.js` 也早就把它列成一个备份池,可那个池子从建成起恒为 0 份
  ——面板上看着"这里有备份在管",实际一份都不会有。2026-09-27 起落盘前先备份
  (`writeJsonAtomic` 的 `backup` 选项),保留池同样默认 5 份,轮换预警走上面那条通道
  (`/api/providers` 的 POST/PUT/DELETE 三个出口都带 `warnings`)。
- [x] **落盘失败时不再"说失败、却已经生效"** —— 三条写路径此前是"先改内存、再落盘":
  落盘失败时接口回 500,而内存里已经是新值,而读内存的正是转发。删渠道那条只回滚了渠道数组
  (槽位与路由的引用已各自落盘);`PUT /api/slots` 与 `PUT /api/routes` 干脆不回滚。
  2026-09-27 起统一成"先落盘、成功了再提交到内存"(删渠道那处是三处一起快照、一起回滚)。

- [x] **`mixctl restore` 备份还原** — 默认预览,显式 `--yes` 才写入,恢复前另存安全备份;
  只处理受管普通文件,超出受支持子集的 TOML 拒绝自动恢复。
- [x] **日志窗口与磁盘历史** — `until`、历史回读、短期快照游标和 API 版 `mixctl logs`;
  UTC 每日+大小轮转、默认保留30天,旧 `.old` 只读保留。
- [x] **槽位用量统计** — 内存和历史 `/api/stats` 返回 `by_slot`,不从模型名猜槽位;
  控制台请求日志页显示当前内存窗口的分槽请求与 token,明确范围、未知槽位和陈旧状态。
- [x] **受控并发 / 故障注入** — `scripts/diagnose-upstream.js` 默认只打本地故障桩,
  覆盖 429/500/401 与各段超时;另有显式确认、单渠道限量的 provider 诊断模式,
  已做本地 mock 验证,未实际调用真实上游。
- [x] **压缩配置与出站选项** — 压缩独立模型/Key、分层上下文窗口、渠道 `direct` 开关;
  Claude 固定槽调整为五个,保留已有备池与事务写入。
- [x] **返回正文归档** — 默认关闭,显式开启后私有、有界留存,满停不删;
  仅能提取上游实际返回的推理字段,不作全面敏感数据脱敏承诺。

### 计划中(还没做)

- [ ] **备份保留池的二次确认**(轮换提示已做,这一步没做)——现在池满时会**当场告诉你**
  要顶掉哪几份(控制台提示 + 服务端日志),但删除照做,没有"停下等我另存"这一步。
  真要做,得把 `backupFile` 拆成"先算再删"两拍,并给控制台加一个确认流。
- [ ] **槽位级预算与费用** — `by_slot` 已能分槽统计请求和 token,尚未做价格换算、预算阈值或超额限流。

## License

[MIT](LICENSE)

## 已知环境坑

- 本机代理为 fake-IP 模式(198.18.0.0/15):不存在的域名会被劫持,TLS 直接重置——
  测试渠道时用真实域名,「TLS 断连」多数是域名不存在而非网络故障。
  这类网络里给 mixrouter 配上出站隧道:`MIXR_UPSTREAM_PROXY=http://127.0.0.1:7890`
  (HTTP CONNECT 代理,支持 `user:pass@`;转发与渠道探活都走它,隧道与 TLS 连接保持复用,
  隧道不通时渠道测试直接报「出站代理不可用」,不会用直连结果报"通")。
- **但国内站点不该进这条隧道**:境外的隧道节点对它是绕远路,还多一层会被中间设备掐断的地方。
  渠道编辑弹窗里勾「**直连国内网络**」(providers.json 的 `direct: true`)后,该渠道的转发与探活
  一律拿直连 agent,`MIXR_UPSTREAM_PROXY` 设了也不进隧道——渠道怎么出网是渠道自己的属性,
  不该跟着环境漂移。探活因此也跳过「先探隧道」那一跳,否则会因隧道不通而误报这个渠道失败。
  字段只存 `true`(不勾就没有这个键)。
- 响应头的值只能是 latin-1:渠道名里的非 ASCII 字符在 `x-mixrouter-*` 头里会被消洗(日志/控制台不受影响)。
- **有网关校验客户端形态**:agentrouter.org 一类对 `User-Agent` 有硬要求(裸 `curl/…` 一律
  `401 unauthorized client detected`),而 Codex 型通道只认 `codex_cli_rs/…`。渠道的 **UA 字段**
  就是给这种上游固定 UA 用的——填上后无论客户端是谁都以该 UA 出站(实测:填 `claude-cli/…` 前
  401、填后 200)。不填则沿用客户端自己的 UA,客户端没带才用兜底值。
- **出网若是 TUN 模式**(如 Clash Verge 的 utun + fake-IP),系统级已经接管路由,
  **不要再设** `MIXR_UPSTREAM_PROXY`——填一个没人监听的端口会把本来能通的上游全弄死。
  端口式代理(HTTP CONNECT)才需要它。
