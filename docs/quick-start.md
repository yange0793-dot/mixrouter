# 快速开始

这份文档回答一件事:**要在哪里改什么,才能让客户端使用你选择的渠道。**

原则是给路径、给字段名、给能直接敲的命令。命令里的 `./mixctl` 都指仓库根的
`mixctl`(可执行);Node 推荐 22 / 24,最低 `>= 18`(见 `package.json` 的 `engines.node`)。

本页只讲"在哪里改什么";机制说明在[参考手册](reference.md),按症状排查在
[故障排查](troubleshooting.md);首次接入向导、兼容测试、撤销与诊断报告的界面说明在
[首次接入与自助恢复](user-readiness.md)。

---

## 0. 起服务

以下新入口从 **v3.7.0** 起提供,用于包含这些脚本的源码或 v3.7.0 及之后的 Release 解压目录。已发布的 **v3.6.1** 运行包
不含 `local` / `doctor`,请按包内 README 使用 `npm start`,数据目录设置见[安装说明](installation.md)。

新安装在相应目录里运行:

```bash
node --version          # 推荐 v22 / v24;最低 v18
npm run doctor          # 本机只读自检;尚未启动、尚无渠道属于警告
npm run local           # 前台运行,Ctrl+C 停止;不需要 npm install
```

`local` 默认把数据放在 `~/.local/share/mixrouter/data`,不写进源码目录。
不自动添加渠道、改客户端配置或安装后台服务。端口被占时可以显式改端口:

```bash
npm run local -- --port 18787 --ui-port 18788
npm run doctor -- --port 18787 --ui-port 18788
```

自定义数据目录用 `--data-dir <绝对路径>`;命令行参数优先于对应环境变量。
`npm start` / `node mixrouter.js` 保留旧行为:不设 `MIXR_DATA_DIR` 时仍在代码目录存数据。
新入口发现源码目录已有运行数据时会要求明确指定,不自动迁移,也不静默开空库:

```bash
npm run local -- --data-dir "/原来保存 providers.json 的目录"
```

若接着用 `mixctl backups` / `restore` / 离线 `logs` 等读文件命令,须给它同一份
`MIXR_DATA_DIR`;`npm run local` 的环境不会反向写进另一个终端。

服务只绑回环,两个口:代理 `127.0.0.1:8787`、控制台 `127.0.0.1:8788`
(`mixrouter.js` 的 `HOST = '127.0.0.1'`,没有 `0.0.0.0` 分支)。前台跑起来后:

```bash
curl --fail http://127.0.0.1:8787/healthz     # 回 {"ok":true,"service":"mixrouter","version":"…"}
open http://127.0.0.1:8788/                   # macOS;其他系统浏览器打开同一地址
```

需要后台运行时使用旧版 `mixctl` 入口(它与前台 `npm run local` 二选一,不要同时启动)。
`mixctl` 默认仍读代码目录的数据,若沿用新入口数据,先设置 `MIXR_DATA_DIR`。
后台派生本身不保证崩溃自愈;只有另行配置了 launchd 托管才有该能力:

```bash
./mixctl start          # 后台常驻,pid 写进 .run/mixrouter.pid
./mixctl status
./mixctl stop
./mixctl restart
./mixctl open           # 打开控制台
./mixctl help           # 全部子命令的用法串
```

`./mixctl start` 如果检测到本机装的是 `*.mixrouter.plist`(launchd 常驻),会走
`launchctl kickstart`,不再另派生一个野进程。常驻 plist 的模板见[命令行与运行边界](cli.md)的常驻一节。

端口、数据目录都可用环境变量改,但**路径类与端口类必须在进程启动前设好**
(`mixrouter.js` 在模块顶层就读它们,require 之后再改不生效):

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `MIXROUTER_PORT` / `MIXUI_PORT` | 8787 / 8788 | 代理口 / 控制台口 |
| `MIXROUTER_ALT_PORTS` | 空 | 逗号分隔,在这些端口上也服务同一个代理(`mixrouter.js` 的 `altPorts()`) |
| `MIXR_DATA_DIR` | 仓库根 | `providers.json` / `routes.json`(现在只承载压缩设置)/ `slots.json` / `sessions.json` / `logs/` 的总目录 |

> 端口设成 `0` 时**不要拿 `/api/state` 的 `proxy_port` / `ui_port` 当真实端口**:
> 那两个字段回的是配置常量,真实绑定端口只在启动横幅里。这条细节与全部路径类变量的
> 完整清单见 [`offline-run-and-acceptance.md`](offline-run-and-acceptance.md) §2,
> 以及 [`reference.md`](reference.md#10-环境变量) 的完整变量表。

从 Release 运行包长期运行时,另有三个**可选**入口(默认只读或只预览,不联网):

```bash
npm run service status    # 只读:发布目录、current、真正在跑的实例、登录服务
npm run service -- install --apply --yes   # 生成 macOS LaunchAgent(不加 flag 只预览)
npm run update            # 默认只读本机
npm run update -- --check # 显式查询官方 Releases
npm run upgrade           # 默认只预览
npm run upgrade -- --version vX.Y.Z --download --apply --yes   # 显式执行
```

`service install` 只写带 `mixrouter-managed` 标记的 plist,不覆盖同 label 的手写文件;
`start/stop/restart` 只通过 launchctl 操作本工具自己的 label。升级停旧实例时只对命令行
确认属于目标发布目录的进程发信号;数据目录只读,失败会切回旧 `current`。完整步骤见
[安装、运行与卸载](installation.md)与[升级与回退](upgrade-and-rollback.md),
边界速查见[首次接入与自助恢复](user-readiness.md)§8。

---

## 新增诊断与方案入口

- 左侧「模型与上下文」：查看上游自报模型与请求上下文分类。模型能力声明只用于诊断，不会改请求参数；不确定就保持未知。
- 左侧「模型方案」：保存当前所选协议组的槽位与后备池，切换先预览再确认。只改服务端槽位，不改客户端模型、effort、压缩或 Bots。

具体范围、数据口径与 API 见[模型诊断与方案](model-insights.md)。

## 1. 加一个渠道(在哪改)

**首选在控制台改**:`http://127.0.0.1:8788/` → 左侧选择 Claude Code / Codex → 「新建渠道」。
字段落进 `<MIXR_DATA_DIR>/providers.json`,接口是 `POST /api/providers`。

两个客户端共用渠道管理页,左侧入口直接切到对应客户端;页内标签也可切换。
渠道库默认列表显示,右上可切成卡片;搜索与启用状态筛选对两种视图都生效。
Claude 主模型和子代理的编辑入口在渠道库下方「模型槽位配置」,展开后配置与应用。
Codex 渠道编辑框可保存「Codex 直连」或「Mixrouter 路由」接入方式。
保存渠道只更新渠道库;点击渠道上的「应用直连」或「应用路由」才写入客户端配置。
同一个上游要在 Claude 与 Codex 两组使用时,点渠道卡片上的同步按钮即可复制到另一组:
地址、Key 清单、模型、备注与出站代理一起过去,`/v1` 按目标端习惯增删;目标组已有同址
渠道时就地更新,不重复创建,并保留那边的启用状态、槽位分配与接入方式。
直连时 Codex 自己请求上游,Mixrouter 只管理配置;路由模式由 Mixrouter 转发请求。
直连时主模型和 reviewer 审查模型可独立选择真实模型名,也可填写自定义模型名;
reviewer 可设为跟随主模型。保存主模型后会同步到同一渠道、仍沿用原默认模型的活动主会话,
下一轮请求使用新模型,保留对话上下文、推理档位和速度档位。
单独选过其它模型的会话和子代理保持原选择;渠道默认模型和路由槽位不变。
直连热切换需要 Node.js 22+ 以及提供 `thread/settings/update` 的 Codex 本机后台;
没有可用后台或同步未完成时,控制台分别显示配置保存与会话同步结果。
切换直连渠道、审查模型或连接模式仍需客户端重新读取配置。
直连模型目录包含当前渠道候选与所选主/审查模型,不再保留 `mixr-*` 路由别名;
已打开的 Codex 需重新读取配置,模型列表才会更新。
连接摘要按磁盘配置显示实际渠道、模型、推理强度与速度档位,也能识别手工写入的直连配置。
Codex 的主模型与审查模型槽位用于路由模式,各自选择渠道与落点模型;
其它自拟槽位在「模型槽位配置」中添加和编辑。已接入路由时选择保存即更新后续别名请求与
托管模型目录,没有独立的推理设置面板或「应用到 Codex」步骤;客户端原有推理强度不变。
Codex 页的「自动压缩阈值」可填 token 数、`250k` 或 `0.5m`,确认保存后只改全局
`model_auto_compact_token_limit`;「恢复默认」只删除该键,不关闭自动压缩。
它不自动扩大 `model_context_window`,已知窗口的 90% 上限会单独显示;
未知窗口显示未确认,不把推算值当运行实测。保存会备份并检查配置版本;
重新打开 Codex 并新建会话使其读取配置,profile / 项目 / 命令行参数仍可能覆盖全局默认。
上方「连接配置」可查看接入地址、协议和写入边界;「已写入配置」不代表真实上游连通。

界面支持系统/浅色/深色主题,`⌘K`(Windows/Linux 为 `Ctrl+K`)打开快速跳转。
桌面可收起左侧导航,从顶栏重新展开;手机上使用导航抽屉。
页面链接可收藏,浏览器前进/后退可切回访问过的页面。主题、视图与侧栏等偏好只保存在当前浏览器,
不会改动路由或客户端配置;浏览器不允许存储时仍可正常使用。

必填与关键字段(`lib/http/console.js` 的 POST 分支逐条校验):

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `app` | 否 | `claude`(默认)/ `codex`。决定进哪一组;建完之后**不能改组** |
| `name` | 是 | 渠道名,须非空 |
| `slug` | 否 | 寻址别名:小写字母、数字与 `. _ -`,最长 32。用于 `slug/模型名` 形式的请求;留空时按归一化渠道名匹配 |
| `base_url` | 是 | 合法 `http(s)` URL,尾部 `/` 会被去掉 |
| `api_key` | Claude 组可后补 | 含换行或控制字符会被拒(400) |
| `models` | 否 | 模型名数组;Claude 组第一项是主模型,支持 `[1M]` 后缀;Codex 组是可选的登记候选列表 |
| `model` | **Codex 组必填** | Codex 渠道默认模型名,独立于候选列表与槽位落点,不填直接 400 |
| `wire_api` | 否 | Claude 组:`anthropic` / `responses` / `chat` / `gemini`;Codex 组:`responses` / `chat` |
| `codex_mode` | 否 | 仅 Codex:`direct` 客户端直连 / `router` 本地路由;未设置时 Responses 默认直连,Chat 默认路由 |
| `ua` | 否 | 渠道级 User-Agent,压过客户端自己的 UA |
| `direct` | 否 | `true` = Mixrouter 请求该渠道时绕过出站代理;与 Codex 客户端直连是两个独立设置 |
| `enabled` | 否 | 默认启用 |
| `keys` | 否 | 多 Key 清单 `[{id,label,key,enabled}]`;建渠道时给了就取第一项当生效 Key,`enabled: false` 的 Key 保存后保持停用 |

各字段的完整形状与模板可以直接照抄 `providers.example.json`(仓库根有配套的 `routes.example.json`)。

**不用手抄模型名**:在「新建渠道」或「编辑」弹窗填入 Base URL 与 API Key,选好上游协议,
点击「获取模型列表」。不用先填名称或保存渠道。已有渠道可使用保存的 Key,多账号可选择
本次获取所用的账号;如果在该账号行填了新 Key,本次会使用尚未保存的新值。

- 获取后可搜索并批量选择模型。Claude 组追加到模型草稿、去重且不改变原主模型;
  Codex 组追加到登记候选列表,不改变独立的默认模型字段。原有手填入口保留。
- 获取与选择只改弹窗草稿,最后点「保存渠道」才会落盘;不会切换生效账号或修改客户端配置。
- 获取会向该 URL 发送 Key,只请求模型清单,不调用聊天接口。列表来自渠道自身,不代表列出的每个
  模型都能成功调用。401/403 请检查 Key 和权限;404 或格式不支持时可继续手填模型。
- 支持裸域名、末尾 `/v1` 与自定义路径前缀。获取接口也接受完整 `/v1/models` 地址,
  但**保存渠道时仍应填 Base URL**,不要保存模型清单端点。不要在 URL 中携带账号、查询参数或片段。

接口参数与获取限额见[参考手册的模型列表获取](reference.md#模型列表获取)。

**`wire_api` 怎么选**(这是最容易配错的一项):

- 渠道直接吃 Anthropic `/v1/messages` → 留空(即 `anthropic`,Claude 组默认)。
- 模型只挂在 Codex/Responses 型通道上(网关不提供 `/v1/messages`)→ Claude 组渠道标
  `responses`,代理在自己进程内翻译 Anthropic ↔ Responses。
- 网关只开 `/v1/chat/completions`(GLM 一类)→ 标 `chat`。
- Gemini 原生 GenerateContent 网关 → 在 Claude 组标 `gemini`,使用路由模式后,
  `claude --model <已登记的 Gemini 模型名>` 即可调用;工具调用与响应由本机转换。
- Codex 组:绝大多数网关是 `responses`(原样转发);只有 `/v1/chat/completions` 的网关才标 `chat`。

配错的表现是 `wire_api_mismatch_error`,不会静默降级。

Codex 的「路由器检测」和模型测活由 Mixrouter 发起。对于只接受官方 Codex 客户端的渠道,
该检测可能返回 403,不能据此判定原生 Codex 直连失败。直连配置状态与路由器检测结果分别显示。

> 转换线的形状与边界见 [`reference.md`](reference.md#4-协议互转)。

**多 Key(同一渠道多账号)**:渠道里的 `keys: [{id,label,key}]` + `active_key`。控制台渠道卡片的
「API key」是一颗下拉,点一下即切账号,不用重启。老式只有 `api_key` 的渠道会被显示成一条
「账号1」(固定 id `klegacy`);加第二把时它按原 Key 解析,不会丢。

想让一把 Key 失效时**自动换到同渠道的另一把**,在「渠道与 Key」页渠道网格下方的
「多 Key 自动备用」面板里按渠道开启(`key_fallback`,默认关闭)。它只影响这一条请求用哪把 Key,
不改 `active_key`、不改模型、不删 Key;压缩专用 Key 永不换号。
语义见[路由与会话](routing-and-sessions.md)§5。

---

## 2. 配模型槽位与压缩设置(在哪改)

这一版**没有通用路由规则,也没有默认路由**。一条请求落到哪里,只由三件事决定
(完整定义见 [`routing-and-sessions.md`](routing-and-sessions.md)§1):

1. 已知压缩请求 → 「压缩设置」里的渠道/模型/Key;
2. 模型名精确等于 `mixr-<槽名>` → 该槽位(含槽位后备池);
3. 模型名与某个**已登记**模型名相同(忽略大小写、去掉末尾 `[1M]`),且**恰好一个**
   启用且有效的渠道登记了它 → 该渠道。

所以"配路由"现在只有两种做法,**不要手写规则**:

- **用槽位**(推荐,尤其一个模型名要落到固定渠道时):在控制台「渠道与 Key」页的
  「模型槽位配置」里把 `main` / `opus` / `sonnet` / `haiku` / `subagent` 分别绑到「渠道 @ 模型」,
  Codex 槽位同理。写入客户端 env 的别名见 §3;`./mixctl slots` 可只读查看,
  `./mixctl split` 可一次配好主链与子代理两路。
- **靠精确登记**:在渠道的模型列表里登记准确模型名,并保证**只有这一个**启用且有效的渠道
  登记它。两个渠道登记同一个名字时请求会明确失败(歧义),不是随便挑一个。

失败是明确的,不会回退到别的模型或渠道:

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `no_route_error` | 模型名没有精确登记,或槽位绑定的渠道已删除 | 去渠道库登记该模型,或修好槽位 |
| `model_ambiguous_error`(HTTP 409) | 多个启用且有效的渠道登记了同一模型名 | 改用槽位别名指定目标、停用/删除多余登记,或使用 `渠道ID/模型名` |
| `provider_disabled_error` | 命中的渠道被停用 | 在渠道卡片上重新启用 |

旧版 `routes.json` 的 `match` / `when` / `priority` / `rules` / `default` 字段**不再执行**,
服务启动也不会删除这个文件;`PUT /api/routes` 接口已移除。
保存「压缩设置」或服务正常退出时,`routes.json` 会用归一化结果整体重写,旧条件字段与
顶层 `default` 不会写回;要留原文请先备份。
`routes.example.json` 现在**只承载压缩设置**,不要再往里手填规则;渠道与槽位的写法参考
`providers.example.json`。

**压缩设置**是左侧独立的视图(`#compact`,旧 `#routes` 链接会跳到这里),取代了原来
「路由」页里那块压缩配置;页面不再有规则编辑器:

- **压缩模型 / Key**:接口 `GET/POST /api/compact`。它选择压缩专用渠道、模型与该渠道的 Key,
  不改主模型和普通转发。Key 默认跟随渠道当前账号;选了固定 `key_id` 就只用于压缩请求,
  不改渠道的 `active_key`;固定 Key 只支持单渠道,不能与 `pool` 并用。
- **压缩上下文窗口**:接口 `GET/POST /api/compact/window`,改的是 Claude Code 磁盘配置里的
  `autoCompactWindow`,可选用户全局 / 项目 `.claude/settings.json` / 项目本地
  `.claude/settings.local.json` 三层,项目层要填项目绝对路径,取值 `100k`–`1M` 或 `auto`。
  字段含义、阈值与生效边界与之前完全一致。

> 会话身份、槽位与后备池、压缩判据的细节见 [`routing-and-sessions.md`](routing-and-sessions.md)。

---

## 3. 接入客户端(客户端 base_url 填什么)

**首选:控制台「渠道与 Key」页顶部的「接入向导」**。它按「检查客户端 → 选/导入渠道 →
选模型与协议 → 可选兼容测试 → 预览并确认写入」走完,不需要手写 JSON,写入前能看到
将要改动的受管字段,写入后可以从同一入口撤销。没确认之前不改任何客户端文件。
字段含义、失败步骤与撤销冲突的处置见[首次接入与自助恢复](user-readiness.md)§1。

下面的命令与手改值仍然有效,适合脚本化或想自己控制每一步的部署。

### Claude Code(Anthropic 协议)

一条命令搞定,它改的是 `~/.claude/settings.json` 的 env,其余键原样保留、写前自动备份:

```bash
./mixctl route claude               # 切到路由模式
./mixctl route claude --slots       # 顺带把槽位表写进客户端 env
```

等价手改是这三样:

```
ANTHROPIC_BASE_URL   = http://127.0.0.1:8787      # 不带 /v1
ANTHROPIC_AUTH_TOKEN = 任意占位值                  # 代理不校验
# 模型名与槽位保持不动 —— 路由就是按它精确匹配的
```

槽位别名由 `--slots` 写入,键名见 `lib/routing/slots.js` 的 `CLAUDE_SLOT_ENV`:
`ANTHROPIC_MODEL`(main)、`ANTHROPIC_DEFAULT_OPUS_MODEL`、`ANTHROPIC_DEFAULT_SONNET_MODEL`、
`ANTHROPIC_DEFAULT_HAIKU_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL`。

> 标了 `wire_api: responses` 的渠道**不能**直接「切换」到直连模式(它只挂 Codex 型通道,
> 直连 `/v1/messages` 必然失败);这种渠道要走**路由模式**。

### Codex(OpenAI Responses 协议)

```bash
./mixctl route codex                # config.toml 顶层 model_provider 换成 mixr-router
```

普通 `./mixctl route codex` 会自动采用已配置且可用的 `main` / `reviewer` 槽位别名,
并设置托管模型目录。缺少这两个槽时,普通接入用首个启用且有默认模型与 Key 的 Codex 渠道补齐;
已有无效槽不会被覆盖,需先修复。**没有 `route codex --slots` 这个命令行参数**,
`./mixctl route codex --slots` 仍会被 `mixctl` 直接拒绝。

首次从直连切到路由后,让 Codex 重新读取连接配置。之后在 Codex 页选择渠道与落点模型,
保存即更新后续 `mixr-*` 请求与托管目录,不需要应用按钮或重启来改变转发落点。
原有 `model_reasoning_effort` 不变,在 Codex 原生控件中调强度。
原生选择器缓存目录和显示名,重新打开客户端才读取新目录;转发落点更新不依赖这一步。
profile、项目模型覆盖与未登记的真实模型名不自动跟随主槽。
已登记的旧默认 ID 仅在原生 Codex 标识、本地路由凭据与可靠会话同时满足时按兼容映射跟随;
显式 `-m` 选择同一旧默认 ID 也会命中,请求上无法区别它与仍持有旧默认的会话。
无关原生模型 ID 与其它 OpenAI 客户端不受影响。

等价手改是在 `~/.codex/config.toml` 里加一个 provider section:

```
base_url               = "http://127.0.0.1:8787/v1"      # 带 /v1
wire_api               = "responses"
experimental_bearer_token = "mixrouter-local"            # 占位,不能为空
# 跟随主槽时,顶层 model 用 "mixr-main",review_model 用 "mixr-reviewer"
# model_catalog_json 指向接入时生成的 mixrouter-model-catalog.json
```

`./mixctl route codex` 是**外科手术式**改写:顶层原位替换、追加 `[model_providers.mixr-*]`
section,用户自己的 section 一字不动,二次切换会清掉旧的 mixr section。

> 本版只接入 Claude Code 与 Codex。旧的 `./mixctl route zcode` 已移除;
> `~/.zcode/v2/config.json` 不再由本项目读写。如果以前用它接过,按
> [升级与回退](upgrade-and-rollback.md#4-把客户端恢复成原来的配置)里原来留下的备份手工撤销。

### 代理端点一览(不用背,记住"两个口")

| 端点 | 协议 | 渠道组 |
| --- | --- | --- |
| `POST /v1/messages`、`/v1/messages/count_tokens` | Anthropic | Claude Code |
| `POST /v1/responses` | OpenAI responses | Codex |
| `POST /v1/responses/compact` | OpenAI responses | Codex(`responses` 协议渠道原样透传) |
| `POST /v1/chat/completions` | OpenAI chat | Codex(`wire_api=chat` 的渠道) |
| `GET /v1/models`、`HEAD <任意端点>` | 探活 / 只读模型清单 | 两组 + 路由目标 |

响应头带 `x-mixrouter-app` / `x-mixrouter-provider` / `x-mixrouter-model` / `x-mixrouter-session`,
排查时先看这四个。

---

## 查看用量

左侧「用量统计」汇总网关日志与 Codex、Claude 本地会话的实际用量,不使用供应商账单,也不估算费用。

- 直连请求从客户端本地记录补入，含 Codex 归档会话、Claude 子会话；重复消息及已由网关记录的请求去重。
  本地记录按客户端配置所在目录查找，读取近 30 天最多 100,000 条用量，不修改原会话。刷新时增量读取。
  本地未记录的 HTTP 状态、耗时与首响应显示为未知，不计入成功率或失败次数；可筛选「状态未知」。
  供应商仅使用会话里的渠道标识匹配，无法确认时显示未知，不把历史请求归给当前渠道。数据来源与导出均保留来源标记。
- Codex 直连的状态、速度、首响应与首字耗时可由原生遥测补充。在 Codex 配置中启用本机 OTLP JSON 日志接收端后，退出并重新启动 Codex。
  Mixrouter 接收端为 `http://127.0.0.1:8788/api/telemetry/codex`，只落盘完成请求的计时摘要；不启用完整追踪、不保存提示词、回答或工具结果。
  用量与遥测按会话、模型、完整 token 数和完成时间唯一对应，不新增第二条用量。已有会话和采集前历史的空值无法回填。
  首字耗时使用请求开始到首个文本、推理或工具参数增量的时间；响应头、`response.created` 和单个 SSE 事件的处理耗时都不代替首字。未出现输出增量的记录仍为空，不据此推算生成 TPS。
  `GET /api/telemetry/codex` 返回接收状态；摘要保留 30 天、最多 100,000 条。自定义控制台端口时相应调整地址。

- 默认查看今天；顶部选择协议组、供应商、实际模型与时间，自定义日期包含结束当天。搜索支持模型、渠道、请求 ID 与会话，停顿或回车应用。
  请求结果与 HTTP 状态码独立筛选：例如「仅失败 + HTTP 200」能找出断流请求。摘要、热力图和明细共用这些条件。
  Anthropic / OpenAI 是协议分组,不代表能区分 Claude Code 与 Codex 客户端。
- 紧凑摘要显示请求数、总 tokens、缓存命中率与成功率，失败次数直接按记录计数，不从百分比反算。总 tokens = 新增输入 + 输出 + 缓存读;
  缓存命中率 = 缓存读 / (新增输入 + 缓存读)。新增输入包含已回报的缓存写入；OpenAI 输入中已包含的缓存读取只计算一次。
  缺少测量值时显示「—」。概览与用量页使用同一数据源。
- 「用量趋势与日历」默认收起，展开后按本地日期排列，可切换 Tokens / 请求。悬停、键盘或「按日查看数据」都能读数。
  按真实日志覆盖显示日历，有更早日志时可继续展开。未覆盖日期不等于零请求;默认日志保留 30 天且最多 100,000 条,超限自动清理最旧记录,
  「全部」也只是目前还能读取的日志,不是历史总账。
- 切换「请求日志 / 供应商 / 模型」；点击供应商或模型名称可进入对应请求。
  请求明细默认只显示筛选结果中最近 1,000 条，可切到「保留历史」查看更早记录；指标与供应商/模型分组仍统计全部匹配记录。
  点击数值表头在当前明细范围排序后分页，每页可选 25/50/100/200 条；未测得的速度与首响应始终排在末尾。
  右侧显示设置可选择请求列与紧凑/宽松行距。「导出本页」保留完整数值、请求 ID 和错误信息，不仅导出缩写。
  实际模型优先展示，悬停可查看请求别名。供应商和模型下拉精确匹配，不会把相似名字混在一起。
- 「数据来源」解释日志覆盖与统计口径。「首响应」测的是请求开始到上游响应头到达,
  不是模型首个文字 token。同步失败会保留并标记旧数据,不会把旧结果说成新筛选的统计。

## 4. 跑测试与离线验收

```bash
npm test                 # = node scripts/run-tests.js,整套 test/*.test.js(仅源码 clone)
npm test -- test/codex.test.js   # 单文件,同样经过隔离入口
npm run smoke            # = node scripts/smoke-offline.js,离线端到端验收,退出码 0 = 全绿
```

**两个入口不同**:GitHub 源码 clone 带完整 `test/`,可以跑 `npm test`;Release 运行包(tarball)
不含开发测试套件,`npm test` 会明确提示缺 `test/` 并让你改用 `npm run smoke`,
不要把它当成安装失败。`npm run smoke` 两个入口都能跑。

`npm test` 走的是 `scripts/run-tests.js`,不是裸 `node --test`。它在跑之前把 `HOME`、
`TMPDIR`、`MIXR_DATA_DIR`、Claude / Codex 的客户端配置路径统一重定向到临时目录,并**过滤掉调用方环境里
所有 `MIXR_` / `MIXROUTER_` / `MIXUI_` 变量**。所以它**永远不碰你的真实配置**,也用不到任何
安装步骤。直接 `node --test` 会跳过这层隔离与总时限。

`npm run smoke` 起一个**临时实例**跑一进一出的真流量:端口由内核分配(显式断言不落在
8787/8788)、上游是进程内 mock(不出网、不花钱)、Key 是现场编的占位串。它不需要你有任何真实
渠道 Key。完整的隔离层次与验收清单见 [`offline-run-and-acceptance.md`](offline-run-and-acceptance.md)。

### 离线故障注入(不花钱)

```bash
node scripts/diagnose-upstream.js --help
node scripts/diagnose-upstream.js --scenario mixed --concurrency 2 --requests 8
```

**默认离线**:起真实临时 mixrouter,上游只连本地故障桩,不读真实渠道配置或 Key。
`--scenario` 可选 `mixed|success|429|500|first-byte|idle|deadline|401`。
受控并发参数(`--concurrency` / `--requests` / `--duration-ms` / `--timeout-ms`)各有硬上限。

还有一种**会花钱**的渠道模式(连接一个真实渠道,须显式确认):

```text
MIXR_DATA_DIR=/absolute/path node scripts/diagnose-upstream.js --mode provider --provider ID --requests N --confirm-run [--model NAME]
```

`--confirm-run` 是执行确认,**不等于取得账号使用授权**;只读该目录的 `providers.json`,
只发 ping 与低输出上限请求。**未实际测试真实上游**。

> 两套模式各自的限额与边界见 [`reference.md`](reference.md#离线故障注入的参数上限)。

---

## 5. 改完代码之后

先在源码仓库跑 `npm test`。`mixrouter.js` 与 `lib/**/*.js` **不热加载**;
等手上在途的请求结束,再按启动方式重启:

- **前台 `npm run local`**:回到原终端按 Ctrl+C,退出后再执行原来的启动命令。
  它没有 pid 文件,不由 `mixctl restart` 管理。另开终端执行 `npm run doctor`,
  自定义的 `--data-dir`、`--port`、`--ui-port` 要与启动时一致。
- **后台 `./mixctl start`**:才使用下面的命令,并沿用启动时的数据目录和端口环境变量:

```bash
./mixctl restart
./mixctl status          # 必须显示「已加载当前源码」
```

`npm run doctor` 与 `./mixctl status` 都会比较服务启动时记下的 `/api/state.code_revision`
与磁盘当前源码的 SHA-256(由 `lib/runtime-code.js` 的 `codeRevision()` 算)。
服务未启动在 doctor 中只是 WARN;重启后还要确认服务探测及源码核对均为 OK。
`./mixctl status` 在不一致或无法核对时退出码为 1。
**`/healthz` 回 200 不能当作补丁生效的证据**——它只说明进程活着。

槽位 / 渠道 / 会话 / 路由等**运行时配置**不计入源码指纹,改它们不需要重启。

改完 UI 顺手确认控制台还能开:

```bash
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8788/
```

排查常见故障见 [`troubleshooting.md`](troubleshooting.md);升级与回退见
[`upgrade-and-rollback.md`](upgrade-and-rollback.md)。
