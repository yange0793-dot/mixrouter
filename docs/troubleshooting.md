# 故障排查

这份文档按**症状**组织。每条先给可执行的排查命令,再给判据与处置。原则是:先看日志与
只读诊断,再谈改配置;不要在没定位前就重启或改 Key。

开始之前记住两件事:

- `./mixctl` 指仓库根的 `mixctl`;**多数命令需要控制台在跑**(走 `http://127.0.0.1:8788`);
  `backups` / `restore` / `gc` 是本地命令,与 `mixrouter.js` 无关。
- 请求日志在 `<MIXR_DATA_DIR>/logs/requests.jsonl`;旧入口默认数据目录是仓库根,
  `npm run local` 默认是 `~/.local/share/mixrouter/data`。**日志里不含 Key 明文**
  (只有 `key_id` / `key_source` 这类非明文来源字段)。

---

## 0. 先分清"服务有没有在跑"

包含新入口的源码/新版运行包可先跑 `npm run doctor`;只查文件、不连端口用
`npm run doctor -- --offline`。它不调用上游、不修改配置,也不会打印 Key 或会话内容。
默认数据目录与 `npm run local` 一致;旧部署用 `--data-dir <原数据目录>`。
纯 JSON 输出用 `npm run --silent doctor -- --json`,分享前检查其中的本机路径。
v3.6.1 发布包尚不含这个命令,使用下方旧入口诊断。

从 Release 运行包安装、由登录服务托管的部署,用 `npm run service status` 看发布目录、
`current` 与**真正在跑的实例**;它只读、不连端口。本工具只认带 `mixrouter-managed`
标记的 plist,不会去猜别的服务。

`npm run local` / `npm start` 的前台进程不写 `mixctl` PID 文件。对它们请看运行终端与
`doctor` 的回环服务结果,不要因 `mixctl status` 的“进程:未运行”就再启动一个服务。
以下 PID 判据仅适用于通过 `mixctl` 或 launchd 启动的部署:

```bash
./mixctl status
curl --fail http://127.0.0.1:8787/healthz
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8788/
```

`./mixctl status` 输出里的三个字段各有含义,别混:

| 输出 | 判据 |
| --- | --- |
| `进程` | `未运行` / pid。说"未运行"而 `curl` 又能通 → 你连的是**另一个实例**(见 §7 端口) |
| `版本` | `package.json` 的 `version` |
| `代码` | `已加载当前源码 <sha>` / `⚠ 源码已更新,运行进程仍是旧版` / `⚠ 无法核对已加载版本` |

**`/healthz` 回 200 只能证明进程活着,不能当作补丁生效的证据。** 判据是 `代码` 那一行:
它比服务启动时记下的 `/api/state.code_revision` 与磁盘当前源码的 SHA-256(`lib/runtime-code.js`)。

---

## Codex 直连正常,经本机路由却返回空正文 502

如果 Codex 报 `502 Bad Gateway: Unknown error`，响应只有 `Connection: close`、
`Content-Length: 0`，而 Mixrouter 日志没有对应请求，先检查客户端到本机的连接。
这类 502 可能来自系统代理，请求尚未到达 Mixrouter。

macOS 上可用 `scutil --proxy` 检查当前代理，再查看代理客户端日志是否出现
`127.0.0.1:8787` / `127.0.0.1:8788 using GLOBAL`。LLG 的绕过列表曾将多个地址
拼成一条分号字符串；即使修正为独立条目，原生 Codex 也可能没有采用系统绕过规则。
通过进程环境显式排除本机地址可以修复这条路径：

```sh
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}${no_proxy:+$no_proxy,}localhost,127.0.0.1,::1"
export no_proxy="$NO_PROXY"
codex
```

将本机绕过保存在统一客户端启动入口，覆盖普通启动、resume、exec 和子进程。
它不依赖渠道名，也不改变远端渠道原有的代理出口。已启动进程需重新启动才能继承环境。

切换渠道还应核对 `[memories]` 中的模型。跟随原主模型的审核与记忆模型会随切换更新；
独立指定的模型保留，直连渠道未登记的记忆模型会显示在 Codex 配置警告中。

## Azure 资源绑定错误

看到 `The requested item was created under a different Azure OpenAI resource` 时,不是本机
session ID 坏了。含完整原生 Responses input、无服务器历史引用且尚未提交输出的请求,
会投影一次并在原预算内同落点重发;日志尝试数包含恢复调用,诊断过程标记 `resource_binding_recovery`。
Codex 原生工具结果的资源 `id` 一并移除,但 `call_id`、结果内容、加密推理和 nullable 推理内容原样保留;
不需要另接独立代理,也不改写会话存档。若历史校验阻止恢复,日志 `resource_recovery_skipped`
会给出固定分类,例如 `server_history_reference`、`invalid_tool_pair` 或 `invalid_history_item`。
AgentRouter 明确端点上的特定 HTTP 400 `Upstream rejected the request as invalid`
可复用同一历史投影与原预算重发,尝试过程标记 `native_history_recovery`;它不证明所有笼统 400
都是 Azure 错误。未知端点、内容拦截、字段/权限错误及不完整历史仍保留原始失败。

历史里含资源 `id` 的内置项(典型是已完成的 `web_search_call`)时投影无法处理,此时若错误
已判为可恢复、目标是官方 AgentRouter HTTPS、且历史完整可复核(显式 input、无服务器引用、
工具调用与结果配对完整、内置项形状已知且已完成),网关会**原样**重投同一份字节并在既有
预算内重试,不删 id、不伪造投影。这类重试在日志里记 `retry_reason: unprojected_resource_retry`,
投影拒绝原因仍记在 `resource_recovery_skipped`。内置项字段未知、未完成、历史含未知项或
配对不全时仍保留原始失败;其他渠道从未有过这种重投。

- 客户端只给服务器引用或工具配对不完整:保留原始上游错误,不猜测删除历史。需由客户端重发
  完整历史或新开会话,不要手工删 `call_id`、工具结果或加密推理来凑通过。
- 重复的已知错误只重发同一投影;预算用完、已发送正文/推理/工具或未知签名错误时,
  不会无限恢复。已输出内容后的中断由客户端自身的 sampling 循环处理,
  网关不会重放整轮。

完整边界见[参考手册 §5](reference.md#5-上游健康超时重试)。其他没有细节的上游错误并不属于本条修复。

## 1. 请求 503:先看错误码

代理的错误码是分型的,`err_class` 与响应体里的 `error.type` 会直接告诉你该往哪查。

| 错误码 | 常见原因 | 怎么查 |
| --- | --- | --- |
| `no_route_error` | 模型名没有任何渠道精确登记;或命中的槽位/渠道已删除(503) | `./mixctl explain <claude\|codex> <模型>`;错误文案会指出是缺登记还是失效引用 |
| `model_ambiguous_error` | 多个启用且有效的渠道登记了同一模型名(409) | 错误文案列出候选渠道;改用槽位别名、停用/删除多余登记,或使用 `渠道ID/模型名` |
| `provider_disabled_error` | 命中的渠道被停用(`enabled: false`) | `./mixctl ls`,渠道名后带 `(停用)` |
| `provider_key_unavailable_error` | 压缩专用 Key 或自动备用使用的账号已失效 | 核对「渠道与 Key」及「压缩设置」中的账号 |
| `wire_api_mismatch_error` | 命中的全是 `responses` 渠道,而客户端说的是 chat(或反过来) | `./mixctl ls` 看每个渠道的 `(responses)` / `(chat)` |

路由准备阶段的拒绝会在返回错误前同步写入脱敏请求日志:`attempts: 0`、`provider`、
`model_out`、`rule` 与 `slot` 为空、tokens 为 0,`err_class` 记录对应错误码,不臆测路由计划。
它们没有发上游;记录日志不额外创建/结算会话、不计为 active。无路由失败不新建会话,
固定 Key 等准备路径此前可能已有记录。历史未记录的拒绝不会回填;
Host、跨站来源、内容类型与坏 JSON 等入口校验错误仍不写这类日志。

Codex 的 `no_route_error` 日志 `err` 以固定诊断开头:
`[Codex identity: native=<bool>, local_auth=<bool>, reliable_session=<bool>]`。
前缀在错误文本截断时仍保留,HTTP 错误 message 原样不改。三个布尔值分别说明是否识别原生
标识、是否使用本地路由凭据、是否取得可靠 `cx:` 会话;日志脱敏也覆盖本次未登记的客户端令牌,
不保存凭据、原始 UA、请求头或请求体。全部为 true 仍须核对精确登记的旧 ID、受管接入配置与路由,
不能据此推断没有请求头证据的历史失败原因。

排查命令(只读、零副作用):

```bash
./mixctl ls                                  # 渠道 + 槽位 + 当前生效 + 配置漂移标记
./mixctl explain claude claude-opus-5        # 这条请求会落到哪个渠道、为什么(槽位/精确登记)
./mixctl explain claude claude-opus-5 --json # 结构化输出,失败时也输出可解析对象且 exit 1
```

### 没有精确目标:缺登记 / 歧义 / 失效引用

这一版没有通用规则,精确登记阶段不命中只有这几种来源,`explain` 的结论与错误文案都会直说:

- **模型名没有任何渠道登记** → `no_route_error`。在渠道的模型列表里补上准确模型名,或给它绑一个槽位别名;
- **多个启用且有效的渠道登记了同一模型名** → `model_ambiguous_error`(HTTP 409),不会替你挑一个。
  用 `渠道ID/模型名` 或槽位别名指定唯一目标,
  或停用/删除多余的登记;
- **槽位或渠道已删除** → `no_route_error`,槽位或槽位后备池指向了不存在的渠道,
  错误文案会指出是哪个槽位/哪条引用。到控制台重新选择槽位目标。

旧 `routes.json` 里的 `rules` / `default` 即使还写着已删除的渠道,也**不再产生任何 503**:
这些字段已不参与请求。启动时也不会因为它们而告警或删文件。

### 渠道停用 / 被删

```bash
./mixctl ls        # [停用] 标记;渠道列表里没有它 = 已被删除
```

停用只在控制台勾回 `enabled` 即可。删除会让引用它的槽位与后备池变成失效引用——上一条。

---

## 2. 失败重试

**症状**:某渠道短时间内所有请求都失败,或"主渠道明明好好的却不用它",或一次请求迟迟不返回。

```bash
./mixctl sessions      # 查看会话活动
curl -s http://127.0.0.1:8788/api/health | python3 -m json.tool
```

`/api/health` 是只读视图,返回三段超时与重试配置,以及每个渠道的
`{provider, app, enabled, eligible, cooldown_until}`:`eligible` 是此刻能不能被挑中,
`cooldown_until` 为旧客户端保留且恒为 `0`,不再影响渠道选择。

判定规则:

- **不设冷却**:渠道与 Key 均不再进行时间冷却,旧 `MIXR_COOLDOWN_SEC` 不再生效。失败只影响本次请求的重试或换号,不会禁用后续请求的渠道。
- **重试**:一次请求最多打 `MIXR_MAX_ATTEMPTS` 次上游(默认 10,同一个渠道会被重复尝试),
  每次重试前等待 `MIXR_RETRY_DELAY_MS`(默认 1000 毫秒)。渠道集中故障时,请求会按这个节奏
  重试到上限才失败;调小等待能更快拿到失败结果,调大则给上游更多恢复时间。
- **端到端总预算优先**:`MIXR_TOTAL_DEADLINE_MS` 用尽后不再重试,即使次数没用完。

---

## 某个上游在浏览器里能打开,mixrouter 却报 TLS 握手失败 / EPROTO

**症状**:日志、「测试」或「模型测活」报 `EPROTO`、`alert 40`、`ERR_SSL_...` 或直接握手失败,
而同一个地址在浏览器里能打开。

判据是同一个 URL 只换出口:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://<上游域名>/v1/models
curl -sS -o /dev/null -w '%{http_code}\n' -x http://127.0.0.1:7890 https://<上游域名>/v1/models
```

直连失败、加 `-x` 成功,缺口就在出站路径,不是 Key 或模型名。

**"浏览器能上"不算数**:VPN 的系统代理模式下,只有主动读 macOS 代理设置的程序(浏览器)
才走 VPN。mixrouter 的每条出站都显式传自己的 agent(`lib/upstream-proxy.js` 的
`transportAgent`),默认不读系统代理;`NODE_USE_ENV_PROXY=1` 配 `https_proxy` 也一样——
实测不传 agent 时 200,显式传 agent 时握手失败,而 mixrouter 恰恰每条都传。两者是两条不同的路。
例外是渠道显式写 `proxy_url: "system"`:每次出站前读 macOS 当前代理(10 秒缓存),
VPN 开关与端口变化自动适应,读取失败回直连。

处置:给这个渠道补 `proxy_url`,只改它的出口(`"system"` 表示跟随系统代理):

```bash
curl -sS -X PUT http://127.0.0.1:8788/api/providers/<渠道ID> \
  -H 'Content-Type: application/json' \
  -d '{"proxy_url":"http://127.0.0.1:7890"}'
```

渠道当前标了 `direct: true` 时,同一请求里带 `"direct": false`,否则会 400(两者互斥)。
传空串 `""` 清除,回到跟随 `MIXR_UPSTREAM_PROXY`。只接受 `http://` CONNECT 代理,
不能带 `user:pass@`、查询串或片段;不支持 SOCKS。

**不要把 `MIXR_UPSTREAM_PROXY` 全局打开当解法**:它会让本来直连就通的国内站点白绕一趟出境,
更慢,也更容易被中间设备掐断。2026-10-28 实测:anyrouter.top 直连失败(TLS alert 40 / EPROTO)、
走 `127.0.0.1:7890` 为 200,而同机的 ps.air-outer.com、wududu.edu.kg 两种出口都是 200
——需要出境的是个别渠道,不是整台机器。

---

## 3. Key 失效

**症状**:401/403,`err_class` 是 `authentication`;或 `provider_key_unavailable_error`。

```bash
./mixctl logs --status err --err_class authentication --limit 50
./mixctl ls                                        # 渠道级
```

分三种,处置不同:

- **渠道本身 Key 被上游拒**:在控制台渠道弹窗里换 Key 或切账号。多 Key 渠道的「API key」是一颗
  下拉,点一下即切账号,立即生效,不用重启。换完在**直连模式**下需要点「重新写入」同步客户端配置;
  路由模式下不用管。
- **老式单 Key 渠道加第二把时把原 Key 挤掉**:渠道一旦有 `keys` 清单,弹窗顶栏那个单行 API Key
  就**不再参与保存**,清单是唯一真相。加第二把时留空的「账号1」会按原 Key 解析——若发现原账号
  没了,检查是不是把清单整体替换成了一行新的。
- **压缩专用 Key 失效**会返回 `provider_key_unavailable_error`。在控制台「压缩设置」中重选账号。

**Key 明文不在日志里**:日志只有 `key_id` / `key_source`;控制台只拿得到掩码(`key_masked`)。

---

## 4. 会话粘性异常

**症状**:同一个对话中途换了渠道(打断 prompt 缓存);或反过来,配置改了却没换。

先确认身份是怎么认出来的——**同一个对话里的所有请求应当共享同一个会话键**:

```bash
./mixctl sessions                       # 每行:分组 / 短 id / 渠道 / 请求数 / 对话标签
                                        # 末尾另附**完整会话键**逐条列出
./mixctl logs --session <会话> --limit 50
./mixctl logs --slot none --limit 50    # 未命中槽的请求
```

| 客户端 | 1 | 2 | 3 |
| --- | --- | --- | --- |
| Claude Code | `x-claude-code-session-id` 头 | body `metadata.user_id` 里的 `session_id` | 内容指纹 `fp:` |
| Codex | `session-id` / `thread-id` / `x-client-request-id` 头 | body `prompt_cache_key`、`client_metadata.session_id` | 内容指纹 `cxf:` |

常见原因:

- **客户端没带会话头**(自定义客户端、中间有别的代理剥了头)→ 退到内容指纹 `fp:` / `cxf:`。
  此时"同内容即同对话";内容变了就是新对话,看起来就是"粘性丢了"。日志里的 `session_kind`
  会告诉你走的是哪一档。
- **会话过期**:空闲 `MIXR_SESSION_TTL_MIN`(默认 720 分钟 = 12 小时)后自动过期,下一条请求按固定选择顺序
  重新解析。粘性异常先看是不是超过了 12 小时。
- **已知压缩请求不参与会话粘性**:它只代表"这一条请求"走压缩目标,不代表对话换了渠道。
  所以看到某一条请求落点不同,不一定是 bug——查那条请求的日志里的 `sticky` 字段。
- **槽位请求**使用全局槽位及其后备渠道。普通请求仍按其模型选择渠道。

---

## 5. 压缩没生效

**症状**:压缩请求走了主模型渠道,或压缩窗口"保存成功"但没感觉。

压缩识别的判据很严:**只读最后一条 user 消息的直接文本块**,必须以发行版 CLI 的
压缩固定前导开头,并包含摘要模板。system、历史消息、工具结果、仅仅引用特征短语的编程任务都不算。
这一判据是内置的,不能通过编辑规则放宽;要改压缩落点,去左侧「压缩设置」选渠道、模型与 Key。
以前写在 `routes.json` 里的自定义内容规则不再执行,所以"以前靠一条自己的规则截到压缩请求"
这种做法已经不可用。

```bash
./mixctl explain --input preview.json          # 带 --input 时不能再给位置参数(模型名)
./mixctl logs --history --json --limit 100 | grep -i compact
```

`--input` 吃的是**预览输入对象**,不是原始请求体;压缩判据读的是其中
`context.compactTexts`(末条 user 消息的直接文本块数组):

```json
{
  "app": "claude",
  "model": "claude-sonnet-5",
  "context": {
    "compactTexts": ["<最后一条 user 消息里的直接文本块>"]
  }
}
```

用 `--input -` 从 stdin 读同一形状:

```bash
echo '{"app":"claude","model":"m","context":{"compactTexts":["…"]}}' | ./mixctl explain --input -
```

判据核过发行版 CLI 2.1.282 的代码与离线反例,**未抓真实压缩请求包**;CLI 更新后判据可能失准
——这时用 `explain` 喂同形状的输入复现最直接。

**压缩窗口"保存成功"的三种不同含义**(别混成一件事):

1. **已写盘** —— 磁盘配置里的 `autoCompactWindow` 改了;
2. **已加载** —— 运行中的会话是否用到新值;保存**不会热改**运行中的会话;
3. **客户端需重开** —— 项目层设置须新开会话,或退出后在该项目目录用 `claude --continue` 继续。

`CLAUDE_CODE_AUTO_COMPACT_WINDOW` 环境值优先于磁盘设置,托管策略与 `--settings` 也可能覆盖;
控件**无法清除环境覆盖**。项目层与本地层要填项目绝对路径,没填时界面显示的是磁盘设置,
**不冒充活会话实际窗口**。

---

## 6. 客户端没接入

**症状**:客户端还在直连上游,或报"连不上""模型不存在"。

```bash
./mixctl status     # 看两个口
./mixctl ls         # 每组的「当前生效」那一行会显示 路由模式 http://127.0.0.1:8787 或具体 base_url,
                    # 以及 ✓(一致) / ⚠配置漂移
```

- **`⚠配置漂移`**:库内选中的渠道与客户端磁盘配置对不上。直连模式下换过 Key / 渠道就要重新写入
  ——在控制台点对应渠道卡片上的「重新写入」,或重跑 `./mixctl route`(路由模式)。
  路由模式下不用管。
- **客户端 base_url 填错**:Claude Code 填 `http://127.0.0.1:8787`(**不带 `/v1`**),
  Codex 填 `http://127.0.0.1:8787/v1`(**带 `/v1`**)。
- **模型名不存在 / 报 `no_route_error`**:这一版按**精确模型名**匹配,没有子串匹配也没有兜底路由。
  先确认某个启用且有效的渠道登记了这个模型名,并且**只有一个**渠道登记它。
  `./mixctl explain` 能直接告诉你是缺登记、歧义,还是槽位/渠道已失效。
- **`wire_api: responses` 的渠道不能直连**:它只挂 Codex 型通道,直连 `/v1/messages` 必然失败。
  控制台里那颗「切换」按钮是禁用的,请改用路由模式。

客户端配置的读写路径:`MIXR_CLAUDE_SETTINGS`(`~/.claude/settings.json`)、
`MIXR_CODEX_CONFIG`(`~/.codex/config.toml`)。
每次改写前都会自动备份。ZCode 接入已移除,`~/.zcode/v2/config.json` 不再由本项目读写。

### Codex 保存槽位后仍显示旧模型

先区分选择器显示名与真实转发落点:已接入本机路由后的槽位保存会热更新后续别名请求,
原生选择器仍可能缓存旧目录,重开客户端才读取新显示名。用日志的 `model_in` / `model_out`
核对转发,不要把显示名未刷新当成热切换失败。
已登记旧默认 ID 的兼容映射支持现有 CLI 标识及 `codex_desktop/`,但仍须精确登记 ID、
本地路由凭据、可靠 `cx:` 会话和受管接入配置;未知 `codex_*` 不自动放行。
若实际得到 `no_route_error`,按 §1 的身份诊断与精确登记检查处理;这一版没有全模型兜底可加。

### Codex 后台记忆任务报无路由

启用 Codex 原生记忆功能后,提取与整理任务可能使用与主对话不同的内置默认模型。
主对话正常不代表这些默认模型也被登记或绑了槽位。先从日志确认实际失败模型,
把那个模型名登记到渠道,或为它绑定槽位。
若已绑定 Codex 的 `main` 槽位,且当前 Codex 支持这两个配置键,可在现有 `[memories]` 表中
仅补缺失的模型配置,让后台任务沿用该槽位:

```toml
[memories]
extract_model = "mixr-main"
consolidation_model = "mixr-main"
```

先备份文件;不要重复添加同名表,也不要覆盖用户已选的记忆模型、`generate_memories`、
`use_memories` 或其他设置。新建会话后生效,不改变前台主模型、推理档位与子代理选模。

---

## 7. 端口被占 / 起不来

服务启动失败时的原话是:

```
启动失败: <原因>(端口 8787/8788 是否被占用?)
```

`mixrouter.js` 的 `listen()` 不绑 `0.0.0.0`,只绑 `127.0.0.1`。

```bash
lsof -nP -iTCP:8787 -sTCP:LISTEN
lsof -nP -iTCP:8788 -sTCP:LISTEN
```

占用的可能是**另一份 mixrouter**(旧 clone、上次没停掉的常驻实例)。判据不是"端口能通",
而是 `./mixctl status` 报的 pid 与 `lsof` 报的 pid 一致。对不上就说明你连的不是这一份。

- 换端口:`MIXROUTER_PORT=8787 MIXUI_PORT=8788` 改端口,但记得**端口类变量必须在 `npm start`
  之前设**(模块顶层读取)。
- **兼容监听**:`MIXROUTER_ALT_PORTS=15721`(逗号分隔)让本进程在别的端口上也服务同一个代理,
  用于接管「旧客户端把 BASE_URL 写死到旧代理端口」的场景。best-effort:端口被别人占着只告警,
  不影响主端口。
- 装 `*.mixrouter.plist` 的机器上,`./mixctl start` 会走 `launchctl kickstart`,不再另派生进程。
  **安装前**用 `scripts/install-macos.sh`(默认干跑)会先检查两个端口是否空闲,占用即失败。

> 端口设成 `0` 时,`/api/state` 的 `proxy_port` / `ui_port` 仍回配置常量(`0`),真实绑定端口只在
> 启动横幅里。这条历史遗留见 [`offline-run-and-acceptance.md`](offline-run-and-acceptance.md) §2。

---

## 8. 日志在哪、怎么读

| 文件 | 内容 | 谁在管 |
| --- | --- | --- |
| `<MIXR_DATA_DIR>/logs/requests.jsonl` | 每条请求一行 JSON,只写白名单字段(名单是 `lib/observability/request-log.js` 里的 `LOG_FIELDS`,不在名单内的字段一律不落盘) | 按 UTC 日界 + 5MiB 轮转 |
| `<MIXR_DATA_DIR>/logs/requests.jsonl.old` | 更早的遗留轮转文件 | **只读、不清理、不压缩** |
| `<MIXR_DATA_DIR>/logs/responses/<id>/` | 返回正文归档(**默认关闭**) | `lib/log-retention.js`,默认保留 2 天 |
| `<代码目录>/logs/launchd.log` | launchd 把 stdout/stderr 重定向到这里 | `lib/log-retention.js`,默认保留 2 天 |
| `<代码目录>/logs/server.log` | 服务日志 | — |

`requests.jsonl` 的关键字段:

| 字段 | 含义 |
| --- | --- |
| `attempts` / `failover` | 实际网络尝试次数 / 是否发生过失败转移 |
| `err` / `err_class` | 终态错误文本 / 错误分型(`authentication`、`rate_limit`、`upstream_server`、`timeout`、`cancelled`…) |
| `slot` | 命中的槽位;空槽记 `none`,缺字段的旧日志记 `unknown` |
| `sticky` / `strategy` / `rule` | 是否走了会话粘性 / 用的策略 / 命中的标识。通用规则删除后,`rule` 只在槽位与压缩这类内置目标上有值;旧日志里的历史值照读 |
| `key_id` / `key_source` | 用的是哪把 Key(**非明文**的来源标记);多 Key 自动备用换号记为 `key_fallback` |
| `provider` / `provider_id` / `provider_app` | 渠道显示名 / 渠道 id / 渠道所在的渠道库。显示名可以重名,按渠道查用 id;`provider_app` 与 `app` 不同说明是 Codex 共用压缩落到了 Claude 渠道。旧日志没有后两个字段 |
| `request_id` | 本进程内尝试过程的 id,对应诊断页「实时尝试过程」与 `GET /api/attempts` |
| `effort` | **真的发上去的那一档**思考强度(原生 Responses 读取出站 reasoning.effort,转换线读取转换结果),不是客户端想要的那档 |
| `model_in` / `model_out` | 客户端说的模型 / 实际发给上游的模型 |
| `bytes_in` | 客户端请求体字节数。首字慢但输出很快时先看这一栏:带截图的历史会让请求体涨到十几 MB,而这段时间上游面板里看不见 |
| `think` / `reasoning` / `tools_dropped` | 排查上游 400 的关键证据 |

### 用 `mixctl logs` 查(需服务运行)

```bash
./mixctl logs 50                                     # 内存中最近 50 条
./mixctl logs --status err --err_class timeout       # 按分型筛
./mixctl logs --app claude --slot subagent --json
./mixctl logs --history --since 2026-09-01T00:00:00Z --until 2026-09-29T23:59:59.999Z --limit 100
```

- 默认查当前进程**内存环**(最近 500 条),默认返回 20 条,**重启后内存环重新开始**;
  查旧记录必须显式 `--history`。
- `--since` / `--until` 包含两端边界,接受 ISO 时间或 epoch 毫秒;建议带 `Z` 或明确时区。
- `--provider`、`--model`、`--session`、`--err_class` 是忽略大小写的**子串**筛选;`--slot` 精确匹配;
  `--status` 接受 `ok`、`err` 或具体状态码。
- `--history` 每页最多 1000 条,响应给 `scope`、`skipped`(跳过的坏行/超长行)和 `next_cursor`。
  下一页用 `--cursor <next_cursor>` 并保留原筛选条件(它隐含 `--history`)。
- 游标是**当前进程的历史快照**,按物理追加顺序从新到旧读,不是按时间戳重排;最多保留 15 分钟、
  进程最多存 32 个快照。`CURSOR_EXPIRED` = 重新发起历史查询;`CURSOR_INVALID` = 检查游标和筛选条件。
  **不能把游标当永久书签。**
- **控制台连不上时**:`mixctl logs` 会退回本机 `requests.jsonl` 的只读尾读(有界反读、坏行跳过),
  只支持位置式条数——带选项的查询没有文件版对应物。只有**连不上**才退回;真的 API 报错原样报到
  stderr 并以非 0 退出。

### 聚合统计

```bash
curl -s 'http://127.0.0.1:8788/api/stats' | python3 -m json.tool
curl -s 'http://127.0.0.1:8788/api/stats?history=1' | python3 -m json.tool
```

`by_slot` 按日志里**明确记录**的槽位累计;空槽记 `none`,缺字段的旧日志记 `unknown`,
**不拿模型名或会话类型猜槽位**。两种统计都返回 `scope` 与 `range`,明确内存/磁盘来源与实际记录范围。
新记录的路由准备阶段本机拒绝也计入失败请求数,但 tokens 为 0;0 tokens 本身不能证明是否
调用过上游,结合 `attempts`、错误码和实际落点判断。
这是用量统计,**不做金额折算**,也不是预算限流。

### 磁盘日志清理

```bash
./mixctl gc            # 预览:只报数,不动盘
./mixctl gc --apply    # 真删
./mixctl gc 7 --apply  # 按 7 天保留
```

清的是 `responses` 归档目录与 `launchd.log`(`MIXR_LOG_RETAIN_DAYS`,默认 2 天,`0` 关闭),
**不碰** `requests.jsonl`。服务内定时器与 `mixctl gc` 共用同一份逻辑,靠 `logs/.retention.lock`
串行——服务在跑时执行也安全。单轮最多删 2000 个归档目录。

---

## 9. 备份与还原(本地命令,不需要服务)

```bash
./mixctl backups                     # 列出三处备份池
./mixctl backups settings.json       # 按文件名前缀筛选
./mixctl backups --diff <备份名>      # 预览一份备份与现役文件的差异(脱敏)
./mixctl restore <备份名>             # 默认只预览,不写文件
./mixctl restore <备份名> --yes       # 确认后执行恢复
```

`backups` 与 `restore` 都是**本地命令**,只读本地备份,不会创建、改写或删除文件(除非 `restore --yes`)。
清点当前覆盖 `providers.json`、`~/.claude/settings.json`、`~/.codex/config.toml` **三处**。
备份保留上限 5 份,轮换在**删除发生之前**预警。

常见问题:

- **`unsupported_toml`**:TOML 只接受普通表及单行字符串、布尔、十进制数。数组、内联表、多行字符串
  等合法但超出子集的语法会被拒绝。**这是拒绝自动恢复,不是判定原配置损坏**——先自行检查原文件与
  备份,不要为了让命令通过而删掉配置。
- **`undecidable_target`**:未给 `--file` 时按备份名推导受管现役文件,推不出或有歧义就拒绝。
  用 `--file <受管现役路径>` 显式指定。
- **还原只接受原目录里的 `.bak-mixui-*`**:不接受任意文件复制,拒绝符号链接、硬链接、目录和超过
  512KiB 的文件。备份内容须通过 UTF-8 与格式校验;写入前会另存安全备份,保留旧备份,再原子替换。

升级与回退的完整流程见 [`upgrade-and-rollback.md`](upgrade-and-rollback.md);
字段与变量的完整清单见 [`reference.md`](reference.md)。

---

## 10. 接入向导失败、撤销被拒

接入向导的入口与字段语义见[首次接入与自助恢复](user-readiness.md)§1;这里按报错查。

**先看检查结果,再看写入**:

- `config.status = invalid`:**配置文件存在但解析不了**(JSON 语法、`env` 不是对象、
  TOML 超出支持子集)。这不是"尚未配置";先修文件或从备份还原。
  向导不会覆盖它。
- `config.status = error`:没有读权限(`EACCES`,预览/写入回 403)或路径不是普通文件
  (`ENOTFILE`,回 500)。两种情况都拒绝写入。检查文件属主、权限与路径,不要为了通过而改
  `MIXR_CLAUDE_SETTINGS` 等路径指向别处。
- `config.status = missing`:文件不存在。可以按新接入处理。
- `binary.found = true` 但 `executable = false`:PATH 里有这个名字但没有可执行位。
  这与"没装"不同,给客户端补上执行权限即可。

常见拒绝:

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `当前选择了 Codex profile…` | `config.toml` 里有 `profile` | 先人工确认 profile 配置,向导不做猜测 |
| `配置在预览后被修改,接入已中止`(409) | 预览之后文件被别的程序或你改过 | 重新预览,不要复用旧令牌 |
| `接入前需要显式确认` / `缺少预览令牌` | 没有 `confirm: true` 或令牌已用/过期 | 重新预览;令牌 5 分钟一次性 |
| `Codex main 槽位须绑定已启用、有模型名和 API Key 的渠道` | 这次写入要带槽位,但 main / reviewer 不完整(未绑定、停用、缺模型或缺 Key) | 先补槽位,或让它只写路由地址与令牌 |

**写入成功但客户端还连旧地址**:先重启客户端(或新建会话),再用
`GET /api/onboarding/<app>` 看 `routed` 是否为 true。仍为 false 时检查是不是有更高优先级的
环境变量、托管策略或 `--settings` 覆盖了客户端配置——向导只改磁盘配置,清不掉这些覆盖。

**撤销被拒(409 或冲突列表)**:说明受管字段在接入后被改过。冲突项会列出
`field` / `current` / `expected` / `restore`。撤销**不会**为了成功而覆盖这些字段:

- 只想恢复某一项:按 `restore` 的值手动改回去,再重新预览撤销;
- 想整体回到接入前:用接入时自动留下的客户端配置备份(见 §9 `mixctl backups` / `restore`);
- 新增的其它设置不在受管字段里,撤销本来就不会碰它们。

接入账本在 `<MIXR_DATA_DIR>/client-managed.json`(`0600`),**含受管字段的写前值,可能有令牌**;
不要贴到 issue 或截图里。

---

## 11. 兼容测试与尝试过程

**测试没跑起来**:

- `confirmation_required`:没有 `confirm_run: true`(界面上是「我知道这会消耗额度」)。
- `key_unavailable`:指定的 Key 被删、停用、重复或不可用。测试**不会**悄悄改用渠道当前 Key
  ——那样测的就不是你选的账号。
- `wire_api_mismatch`:Codex 的 chat 客户端落到了非 chat 渠道。换协议或换渠道。
- `time_limit` / `output_limit`:到上限被中止,不是"通过";按上游异常或无响应处理。

**怎么看结果**:

- `authentication` 是**派生项**,由三项实际生成检查反推;三项都 skipped 时它也会 skipped。
- **401 与 403 不同**:401 是凭据被拒;403 只说明这次请求没权限(模型、区域、风控),
  不能据此判定 Key 失效。用同渠道其它模型再试一次来区分。
- 一次通过只代表那一时刻、那个模型 / Key / 协议;不代表持续健康,也不覆盖图片与思考回放。
- 兼容测试**不写会话绑定、不修改真实请求状态**,所以测试通过后真实请求仍可能失败;
  真实请求的结果去诊断页看。

**尝试过程为空或对不上**:

- `GET /api/attempts` 只有**本进程内存**里的数据:最多 100 条、15 分钟未更新过期、重启清空。
  查更早的请求用 §8 的 `requests.jsonl`(按 `request_id` 关联)。
- 路由准备阶段本机拒绝只写请求日志,`attempts: 0`,不会创建 trace;没有尝试过程不是日志丢失。
- 页面只在「诊断」页可见时每 2 秒轮询;切到别的页就不刷新,不是卡住。
- 一条 trace 里的事件是白名单字段;看不到 prompt、Key 或上游 URL 是设计如此。

**错误解释给出的结论是 `unknown`**:说明没有足够信息归类。按 `action` 里的指引去诊断页
按 `request_id` 看真实尝试,不要据此改 Key。`uncertain: true` 表示"可能是另一种原因",
403 与 4xx 请求错误默认都会这样标。

---

## 12. 服务安装、检查更新与升级失败

```bash
npm run service status
npm run update                 # 不联网
npm run update -- --check      # 显式联网
npm run upgrade -- --help
```

| 报错 / 现象 | 原因 | 处置 |
| --- | --- | --- |
| `foreign_plist` | 同 label 的 plist 存在但没有 `mixrouter-managed` 标记 | 工具不会覆盖或删除它;改 `--label`,或先人工确认那份文件 |
| `legacy_label` | 指定了 `com.<用户名>.mixrouter`(旧安装脚本的 label) | 本工具只写 `com.<用户名>.mixrouter.managed`;旧服务用原来的方式停用或更新 |
| `not_owned` | 无法证明目标 pid 属于该发布目录:命令行不是「`node` + 该目录的 `mixrouter.js`」,pid 文件与进程启动时间不吻合,`/api/state` 自报的 pid 与源码指纹也对不上 | 可能是 PID 复用或别的服务;先用 `service status` 核对。没有强制开关,`--force-kill` 已移除 |
| `current_not_symlink` | `releases/current` 是普通目录 | 有人手工建过;人工处理后重试,工具不会删目录 |
| `downgrade_refused` | 目标版本低于当前 | 回退用 `--rollback-to <旧发布目录>`,不要降级安装 |
| `same_version` | 目标版本与当前相同 | 确实要重装再加 `--allow-same` |
| `sha256_mismatch` / `checksum_mismatch` / `checksum_name_mismatch` | 包内容与校验和不符 | 重新下载;不要跳过校验 |
| `checksum_required` | 本地包旁边没有 `.sha256`,也没给 `--sha256` | 补上校验和;这一项不能跳过 |
| `unsafe_archive` | 包里有绝对路径、`..`、链接或特殊文件 | 拒绝使用这份包 |
| `version_mismatch` / `code_revision_mismatch` | `package.json`、入口 `VERSION`、RELEASE-INFO 对不上 | 包不是这一版,重新获取 |
| `data_dir_invalid` | 数据目录里的 JSON 解析失败(或不是普通文件) | 先备份并修复数据再重试;没有跳过开关(`--force` 已移除) |
| `release_exists` | 已存在同名发布目录 | 发布目录不可变;换 `--release-name` 或人工确认 |

升级默认**只预览**;没有 `--apply --yes` 不会写文件、不动服务。升级工具只读数据目录,
不迁移、不备份;恢复失败会明确报告,并尽量切回旧 `current`。完整流程见
[升级与回退](upgrade-and-rollback.md)。

**退出控制台页面不会停服务**:控制台是浏览器页面;服务是否在跑看 `service status` 或
`curl --fail http://127.0.0.1:8787/healthz`,不要因为关掉标签页就重启。

---

## 13. 多 Key 自动备用没生效

```bash
curl -s http://127.0.0.1:8788/api/keys/health | python3 -m json.tool
```

- **开关默认关闭**,且按渠道单独开启。渠道只有 1 把可用 Key 时**选号结果与关闭时相同**,
  但仍会记录失败并在 `/api/keys/health` 里显示最近失败;不因 `Retry-After` 添加等待。
- **控制台切换生效 Key 不会迁移已在粘性中的会话**:它们继续用上次成功那把,直到那把失败
  (或粘性记录被容量上限淘汰)才重新按"生效 Key 优先"挑选。
  本请求全部 Key 已失败时不添加等待,使用本会话原本那把(标记 `all_failed`),模块本身不会
  拒绝普通请求。
- **固定 Key 永不换**:压缩专用 Key 属于显式配置,失败时直接报错,
  不会自动换号。看到"明明有备用 Key 却没用",先确认这条请求是不是固定了 Key。
- **5xx 与网络错误不换号**:它们与账号无关,不会禁用渠道或 Key。只有 401/402(账号级)
  与 403/404/429(模型级)会归因到 Key,完整表格见
  [首次接入与自助恢复](user-readiness.md)§7。
- **粘定的 Key 被删除/停用**:返回 503 `provider_key_unavailable_error`,不会静默改号。
  到「渠道与 Key」页修 Key 清单。
- **状态只在内存**:重启服务后健康视图清空,属正常。`/api/keys/health` 只显示渠道与 Key ID、
  状态、范围、状态码与时间(接口里另有失败次数),没有 Key 明文。
- 换号来源在日志里是 `key_source: "key_fallback"`;不修改渠道的 `active_key`,也不删任何 Key。

---

## 14. 兜底:先跑这三条

环境是不是好的、问题在代码还是在环境,按这个顺序过一遍就够:

```bash
node -v                                  # 需要 ≥ 18
npm test                                 # 全绿;不需要 install
npm run smoke                            # 退出码 0 = 全绿;零 Key、不出网、不占 8787/8788
```

若 `npm run smoke` 挂了,按它的 FAIL 行定位——它的端口归属硬闸门会明确区分"我起不来"与
"那个口上是别人的实例"。完整验收清单见 [`offline-run-and-acceptance.md`](offline-run-and-acceptance.md)。
