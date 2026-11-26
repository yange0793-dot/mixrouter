# 路由与会话

这份文档讲的是「一条请求最后落到哪个渠道的哪把 Key」这件事。槽位字段清单见
[`quick-start.md`](quick-start.md),这里讲判定顺序、会话身份、手动绑定、自动渠道粘性与压缩设置。

**Claude Code / Codex 经 MixRouter 转发时,先识别压缩,再检查手动会话绑定。** 未绑定的普通请求按槽位或登记模型寻址,没有通用匹配规则或全局默认路由。

---

## 1. 固定的选择顺序(唯一定义在 `lib/routing/resolve.js`)

`resolveRoute()` 按下面的顺序求值,命中即返回:

| # | 阶段 | 说明 |
| --- | --- | --- |
| 1 | **已知压缩请求** | 只有被识别为压缩的请求(判据见 §8)走「压缩设置」里的渠道、模型与 Key,不受手动会话绑定影响 |
| 2 | **手动会话绑定** | 普通请求命中已有会话的绑定时,优先使用绑定的渠道和可选的固定 Key,不走其他渠道的后备(见 §4) |
| 3 | **槽位别名** | 请求模型名**精确等于** `mixr-<槽名>` 时命中(Claude 组另兼容 `claude-mixr-<槽名>`;末尾 `[1M]` 只改窗口、不参与路由):按全局槽位表选择;槽位有自己的后备池时按序重试 |
| 4 | **精确登记模型** | 模型名与某个**已登记**模型名相同(忽略大小写、去掉末尾 `[1M]`),且**恰好一个**启用且有效的渠道登记了它 → 落到该渠道 |
| 5 | **前缀命名空间(回退)** | 请求名形如 `provider/model` 时,前缀按渠道 id、寻址别名(`slug`)、归一化渠道名(小写、去掉空格/连字符/下划线)匹配;命中唯一渠道且该渠道登记了 `model` 才落点 |

第 5 段只在第 4 段**零命中**后尝试,因此 `moonshotai/kimi-k3` 这类自带斜杠的字面模型名仍按
精确登记命中;它的用途是让 `agentrouter/gpt-6.1-sol` 这种「渠道前缀 + 模型名」可用,并让
`GET /v1/models` 能对同名模型给出不歧义的名字。前缀认不出、命中多个渠道,或渠道没登记该模型,
都明确失败,不猜。

没有手动绑定且寻址未命中时**明确失败**(`no_route_error`),不会落到别的模型、别的渠道或任何默认目标。
常见原因分开说:

- 模型名没有任何渠道登记,或 `provider/model` 的前缀解析不到唯一渠道 → 提示去渠道库登记该模型、
  为它绑一个槽位别名,或给渠道设一个寻址别名;
- **多个**启用且有效的渠道登记了同一个模型名 → 歧义,明确失败并说明是哪几个渠道
  (HTTP 409 `model_ambiguous_error`);使用 `渠道ID/模型名` 或槽位别名指定唯一目标,
  或停用/删除多余的那一份登记;
- 命中的槽位或渠道已停用、已删除 → `provider_disabled_error` / `no_route_error`,
  错误文案会指出是哪个槽位或渠道。

`mixctl explain` 与 `POST /api/routing/preview` **复用同一个 resolver** 的 trace 回调,不另写一套
匹配算法。预览只解释当时快照;配置、健康或池游标随后变化,以及重试,都可能让实跑落点不同。

旧的通用匹配(`match` 子串、`when` 条件、`priority` 排序、可配置 `default`)已经删除:
`routes.json` 里的这些字段**不再参与任何请求**,`PUT /api/routes` 也不再提供。
文件仍留在数据目录里(它现在只承载压缩设置),**服务启动不会删除或改写它**。

---

## 2. 槽位路由(把某个槽钉到某个渠道 @ 模型)

Claude Code / Codex 的全局槽位表存在 `<MIXR_DATA_DIR>/slots.json`(`{ version: 1, claude, codex }`,
`mixrouter.js` 的 `saveSlots`)。别名由 `lib/routing/slots.js` 的 `slotAlias()` 生成:
`mixr-` + 槽名;Claude 组另认兼容别名 `claude-mixr-<槽名>`,两者指向同一个槽。
匹配前会去掉末尾的 `[1m]` 并忽略大小写(那是上下文窗口标记,不改路由)。

**Claude Code 五个固定槽**(`CLAUDE_SLOTS`),别名写进客户端 env 的键名在 `CLAUDE_SLOT_ENV`:

| 槽 | 别名 | 客户端 env |
| --- | --- | --- |
| `main` | `mixr-main` | `ANTHROPIC_MODEL` |
| `opus` | `mixr-opus` | `ANTHROPIC_DEFAULT_OPUS_MODEL` |
| `sonnet` | `mixr-sonnet` | `ANTHROPIC_DEFAULT_SONNET_MODEL` |
| `haiku` | `mixr-haiku` | `ANTHROPIC_DEFAULT_HAIKU_MODEL` |
| `subagent` | `mixr-subagent` | `CLAUDE_CODE_SUBAGENT_MODEL` |

`fable` 槽已移除(Claude Code 在当前接法下不消费 `ANTHROPIC_DEFAULT_FABLE_MODEL`),
加载时会从内存槽表清理旧 `fable` 与未知 Claude 槽,**不因启动而改写磁盘槽表或客户端配置**。

**Codex 自拟槽名**:槽名须匹配 `^[a-z0-9][a-z0-9-]{0,23}$`(`CODEX_SLOT_NAME_RE`),
如 `worker`、`reviewer`;路由模式下直接 `codex exec -m mixr-worker`。`GET /v1/models` 也会列出这些别名。
Codex 的 `main`、`reviewer` 和自拟槽位都分别选择**渠道**与**落点模型**,可从渠道登记模型中挑选
或填写自定义模型。显式落点只改变该槽,不会改变渠道默认 `model` 或其它槽;留空继承渠道默认值。
`PUT /api/slots` 同渠道省略 `model` 保留原值,换渠道且省略则恢复新默认,传 `model: ""` 明确恢复继承。
状态中的 `model` 是有效落点,`configured_model` 是显式保存的值(空串即继承)。

已接入本机路由后,一次 `PUT /api/slots` 保存即更新后续别名请求的服务端落点与托管模型目录,
**无需另点应用或重启 Codex 来改变转发落点**。客户端默认使用可用 `main` / `reviewer` 的
稳定别名,目录显示名标明当前落点;保存不改 `model_reasoning_effort`,推理强度仍由 Codex 控制。

首次从直连切到本机路由仍需单独确认接入,让客户端读到本机 provider 与别名配置。
原生选择器缓存目录和显示名,实测没有可用的刷新接口;重新打开客户端可读取新目录,
转发落点热更新不依赖界面刷新。`profile`、项目配置或未登记的真实模型名不自动跟随全局 `main`。

兼容旧会话仅精确匹配托管目录登记的旧默认模型 ID,并同时要求原生 Codex 标识、本地路由凭据、
可靠 `cx:` 会话与本机受管接入配置。标识支持现有 Codex CLI 形式和 `codex_desktop/`,
不放宽其它未知 `codex_*` 前缀;满足时按兼容映射跟随对应槽位。显式 `-m` 选择同一旧默认 ID
也会命中,请求上无法区别它与仍持有旧默认的会话。无关原生 ID 与其它 OpenAI 客户端不受影响。
没有手动会话绑定时,携带对应 `mixr-<槽名>` 的请求按槽路由;在途请求不因保存而中途换模型。

槽位路由的几个边界:

- **槽位请求使用自己的候选池**,普通请求的自动渠道记忆继续用于后续普通请求。手动会话绑定优先,
  命中时不使用槽位后备池。
- **槽位可以配后备池**。在槽位绑定的主渠道之外,`pool` 里只写**后备成员**即可——
  `resolveSlot` 会自动把槽位的 `provider` 排到池首(不用重复写主渠道);`strategy` 默认
  `priority`,主渠道不可用时落到后备。备池通过控制台槽位行的「编辑后备池」配置
  (底层是 `PUT /api/slots`),也可以直接改 `slots.json`。
- 后备池编辑器目前只维护 **Claude 槽位**(Codex 槽位写入客户端时是单一渠道,界面不提供编辑入口),
  且只改**后备成员与顺序**,保存对 `pool` / `strategy` / `dropTools` 是部分更新:
  主渠道始终由服务端排在池首,非 `priority` 的策略原样保留,不会被悄悄改成 `priority`;
  保存空列表 = 清空后备池(主渠道不变)。界面与验收边界见
  [首次接入与自助恢复](user-readiness.md)§4。
- **不改变手动会话绑定或自动渠道记忆**。经槽位路由的请求只按槽位表选择本次落点。槽位自己配了
  pool 时,它会推进**槽位自己的**池策略游标(与其它槽位分开)。渠道停用/删除会得到明确的
  `provider_disabled_error` / `no_route_error`。

```bash
./mixctl slots                  # 查看槽位表(别名 → 渠道 @ 模型)
./mixctl route claude --slots   # 切路由模式并同时写入槽位 env
```

### 独立 Bots 模型(`/api/bots`)

Claude Code 渠道页的「Bots 模型」按 **Bot 名字精确匹配**，每位成员分别选择渠道、已登记模型和
可选 Key。留空 Key 跟随该渠道的当前账号；指定 Key 不会改变渠道的全局生效账号。
保存只写 `<MIXR_DATA_DIR>/bots.json`，不修改 `slots.json`、压缩规则、客户端模型或推理强度，
也不发送任何模型请求。配套 Bot 运行器从下一次发言开始读取新绑定，在途请求不切换。

`GET /api/bots` 返回保存的绑定、可选目录和修订号；`PUT /api/bots` 携带 `expected_revision`
保存整张表，陈旧修订返回 409，非法或失效目标明确失败，不自动换成其它模型。此配置不是
Claude Code 原生新增槽位，也不会自动创建带工具的长驻 Agent；讨论仍由配套 `/bots` mod 执行。

### 主链 + 子代理双路(`/api/claude/split`)

「主链固定走便宜渠道,子代理换来源」这类配置,原先要在控制台逐槽绑定,容易漏改某一槽。
`mixctl split` 把它收成一次原子操作:

```bash
./mixctl split p-main main-model p-sub sub-model --apply    # 主链四槽 + 子代理槽
./mixctl split subagent p-alt alt-model[1M] --apply         # 只换子代理来源
```

- 一次请求里 `main` / `opus` / `sonnet` / `haiku` **四个槽绑定同一个**「渠道 @ 模型」,`subagent`
  单独绑一个——这样任一副槽漏配都不会悄悄回落到主链模型上。
- 换来源只改槽位表:已在运行的进程下一次按槽位路由的请求就读到新落点(读内存槽表),**不必重启**;
  不带 `--apply` 时只落 `slots.json`,**不碰客户端配置**。
- 两路各用各的 Key:转发时按命中渠道取上游凭据,客户端送来的 token 顶不掉它。
- 重启不回放旧快照:客户端 env 只在 `--apply` 时写一次,进程启动只读 `slots.json`。

---

## 3. 会话身份与粘性

同一个 Agent 里不同对话可以各用各的 Key,靠的是会话身份。

### 对话身份是怎么认出来的

按可靠性依次兜底(`lib/session/identity.js`):

| 客户端 | 1 | 2 | 3 |
| --- | --- | --- | --- |
| Claude Code | `x-claude-code-session-id` 头 | body `metadata.user_id` 里的 `session_id` | 内容指纹 |
| Codex | `session-id` / `thread-id` / `x-client-request-id` 头 | body `prompt_cache_key`、`client_metadata.session_id` | 内容指纹 |

两种客户端的会话键前缀不同、互不串味:Claude 是 `cc:`(头/元数据)与 `fp:`(指纹),
Codex 是 `cx:` 与 `cxf:`。都没有(自定义客户端)就用「system/instructions + 首条用户消息」做
sha1 内容指纹,同内容即同对话。

同一个对话里的请求——包括子代理、`count_tokens`、标题生成——只要客户端带了同一身份,
就共享会话键。没有手动绑定时,普通请求**在该渠道内**默认沿用同一个 Key,减少换号对 prompt 缓存的影响;
槽位请求按槽位表走,压缩请求不参与普通会话粘性,Key 失效换号和失败重试仍可能改变落点。

渠道本身不再有"池"可轮转:没有 `round_robin` / `weighted` / `least_used` / `random` 这些在渠道库中按请求分配渠道的策略。
槽位后备池仍然按 `priority` 语义(主渠道优先、后备按顺序)工作。

### 失败重试

上游返回 429/5xx 或连不上时,代理会在**尚未向客户端写任何字节**之前重试
(一次请求最多打 `MIXR_MAX_ATTEMPTS` 次上游,默认 10;同一个渠道也会被重复尝试),
每次普通重试前等待 `MIXR_RETRY_DELAY_MS`(默认 1000 毫秒),不建立渠道冷却时间。
全部失败时按现有错误透传规则收尾;
端到端总预算(`MIXR_TOTAL_DEADLINE_MS`)用尽后不再重试。

同一渠道内的协议转换线另有自己的重试预算:`MIXR_CONV_RETRIES`(默认 3,`responses` 线上是轮换
`prompt_cache_key`)。一次请求的上游调用总上界为两者之和,默认 13。

> 相关环境变量:`MIXR_SESSION_TTL_MIN`(默认 720 分钟)、`MIXR_SESSION_MAX`(1000)、
> `MIXR_MAX_ATTEMPTS`(10)、`MIXR_RETRY_DELAY_MS`(1000)、
> `MIXR_SESSION_LABEL=0`(关掉对话标签采集)。
> 对话标签存在 `sessions.json` 的会话记录里,**不写进请求日志,也不进 `/api/metrics`**;
> 也就是说 `sessions.json` 含对话内容片段,属于敏感文件。`MIXR_SESSION_LABEL=0` 关闭采集。

---

## 4. 会话活动与手动绑定

控制台「会话」和 `mixctl sessions` 展示每个对话的最近实际渠道、模型、请求数和用量。可以按协议组或会话 ID 查找历史请求。

在控制台「会话」中,可为 MixRouter 已见过且有稳定会话键的 Claude Code(`cc:`)或 Codex(`cx:`)会话选择一个渠道,
并可选定该渠道内的一把 Key;指纹会话不支持手动绑定。绑定仅影响该会话经 MixRouter 转发的普通请求,识别到的压缩走自己的路由。

- **渠道与模型**:绑定渠道优先于槽位和未绑定时的路由。绑定渠道与槽位渠道相同时,保留槽位模型;否则,若绑定渠道精确登记了请求模型就使用该模型,未登记则使用该渠道的默认模型。不会尝试其他渠道,包括槽位后备池。
- **Key**:留空时跟随该渠道当前生效的 Key,并使用该渠道正常的多 Key 备用规则。固定 Key 后,该会话不会自动换号,失败也不会修改该渠道共享的 `active_key`。绑定的渠道或固定 Key 不可用时明确报错,不会暗中换目标。
- **保存与清除**:绑定随会话记录存入 `sessions.json`,不会因会话不活跃而过期。清除绑定恢复正常路由;删除会话也会删除绑定,下一次请求重新建档,历史请求仍可在日志中查看。修改绑定只影响后续请求,不会切换在途请求的凭据。

`GET /api/sessions` 返回每条记录的 `session_binding`(未绑定为 `null`)和 `session_binding_editable`。
`PUT /api/sessions/<会话键>/binding` 使用 URL 编码后的完整会话键,传 `{"binding":{"provider":"渠道 ID","key_id":"Key ID"}}` 保存,
省略 `key_id` 则跟随渠道当前 Key;传 `{"binding":null}` 清除绑定。

## 5. 多 Key 自动备用(可选,默认关闭)

同一个渠道里有多把 Key 时,未固定 Key 的请求默认用该渠道当前生效那把(`active_key`);一把 Key 失效
会重复打在同一个账号上。多 Key 自动备用解决的是这件事,但它是**显式开关**,按渠道单独开启
(控制台「多 Key 自动备用」面板,底层字段 `key_fallback: true`)。

开启后的语义(实现见 `lib/routing/key-fallback.js`):

- **先粘性,后换号**。普通自动路由中,同一会话优先用上次成功的 Key;失败时按生效 Key 优先、其余按清单顺序尝试备用 Key。成功后更新会话粘性。手动绑定渠道但未固定 Key 时,仍可使用该渠道的多 Key 备用(见 §4)。
- **仅在本请求排除失败 Key**。401/402 按账号归因,403/404/429 按模型归因;网络错误、5xx 与其他 4xx 不触发换号。失败记录不阻止新请求或并发请求使用相同 Key。
- **不设等待窗口**。不创建 Key 冷却截止时间,不因 `Retry-After` 添加等待。`wait_ms` 恒为 `0`;本请求全部 Key 失败时标记 `all_failed`,仍受现有调用次数与总预算约束。
- **固定 Key 永不换**。压缩设置或手动会话绑定指定的 Key 不参与自动备用。固定 Key 被删除、停用或不可用时明确报错,不静默换号。
- **不改配置**。不修改 `providers.json`、`active_key` 或模型;备用选择只替换本请求的 provider 副本。
- **复用同一候选**。换号重试使用同一渠道,不推进候选游标,不扩大预算。普通重试间隔 `MIXR_RETRY_DELAY_MS` 保留。
- **失败记录只供诊断**。`/api/keys/health` 显示 `state: "failed"`、失败范围、状态码及更新时间,`until` 恒为 `0`。记录有界且只保存在内存;成功时清除对应诊断记录。
- 仅一把可用 Key 时不换号、不等待。兼容测试使用独立替身,不污染真实会话的粘性和失败记录。

日志里换号记 `key_source: "key_fallback"`;Key 明文仍然不进日志。排查看
[故障排查](troubleshooting.md)§13。

---

## 6. 实际请求与自动粘性

`GET /api/sessions` 的 `actual` 记录最近真实请求使用的渠道、模型、槽位和状态。还没有请求记录时返回 `null`。
最近实际落点不等于手动绑定,修改绑定也不会重写历史落点。没有手动绑定的普通请求仍可使用自动渠道记忆;
识别到的压缩请求单独路由。

## 7. 协议互转(Anthropic ↔ Responses ↔ Chat)

三条线都是**进程内**双向转换,不用在客户端那侧再挂一个转换代理。落点由渠道的 `wire_api` 决定
(`lib/routing/endpoints.js` 的 `wireOf`):Claude 组默认 Anthropic,标了 `responses`/`chat` 就走转换;
Codex 组默认 `responses`,`chat` 型才转换。

| 线路 | 请求方向 | 响应方向 |
| --- | --- | --- |
| Anthropic → Responses | `system→instructions`、`tool_use→function_call`、`tool_result→function_call_output`、图片→`input_image`、`max_tokens→max_output_tokens` | Responses 的 JSON/SSE 译回 `message` / `message_start…message_stop`(明文 reasoning 保留为 thinking,usage 穿过翻译层) |
| Responses → Chat | `instructions→system`、`developer→system`、`function_call→assistant.tool_calls`、`function_call_output→role:tool`、`reasoning` item 丢弃、自动加 `stream_options.include_usage` | chat SSE 译回 responses SSE;**首个文本 delta 之前先发 `response.output_item.added`**;工具调用整包下发 `function_call` item |

几条容易踩的实现约定(实测得出,已进回归):

- **思考回放按实际出站模型选格式**,不按渠道也不按客户端别名:`gpt-6-astra` / `gpt-5.6-sol` 用
  `summary:[{type:"summary_text",text}]`,DeepSeek 用 `content:[{type:"reasoning_text",text}]`。
  不能同时塞两种字段,也不能删历史 thinking 规避校验;`[1M]` 后缀不改变这个选择。
- **工具定义必须显式写 `strict: false`**。Responses 请求省略 `strict` 时上游会尝试把 schema 规范化成
  严格模式,严格模式要求 `properties` 里每个键都出现在 `required` 里——结果是客户端工具调用的
  **可选参数从未被省略**(`isolation` 一类字段每次都被填满)。`lib/tool-input-prune.js` 只删空占位,
  删不掉非空字符串,所以旧防护挡不住它。
- **图片两处都转**:消息体里的图片,以及 `tool_result` 里的图片(截图类工具的结果就是这种形状)。
- **`count_tokens`** 在 Responses 型上游没有对应端点,mixrouter 本地按请求体积估一个 `input_tokens` 回去。
- `/v1/chat/completions` 端点也开着。若命中的渠道全是 `responses` 协议渠道,会明确回
  `wire_api_mismatch_error`,不做静默降级。
- **`/v1/responses/compact`** 归 Codex 组(`kind='responses/compact'`),`responses` 协议渠道
  **原样透传**到上游的 `/v1/responses/compact`(不翻译、不降级、不悄悄落到 `/v1/responses`);
  `chat` 网关没有这个端点,会明确拒绝。

> 各线完整的字段映射、思考回放与 /effort 口径见 [`reference.md`](reference.md#4-协议互转)。

---

## 8. 压缩设置与压缩窗口

压缩是**独立的一类请求**,不是把整个会话改绑到压缩渠道,也不再由可编辑的通用规则承载:
它是固定内置的识别判据 + 一处「压缩设置」,在 §1 的第 1 段生效,不使用手动会话绑定。

**Claude 识别判据**:只读**最后一条 user 消息的直接文本**块,必须以发行版 CLI 的压缩固定前导开头,
并包含摘要模板。system、历史消息、工具结果或仅仅引用特征短语的编程任务都不算。当前判据核过
CLI 2.1.282 的发行代码和离线反例,**未抓真实压缩请求包**;CLI 更新后需重新核对。

**Codex 识别判据**:本地压缩的 `/v1/responses` 请求,只检查 `input` 最后一项 user 消息的直接
文本,以 Codex CLI 0.166.0 的完整 `CONTEXT CHECKPOINT COMPACTION` 首段开头才命中。
`/v1/responses/compact` 则按专用端点识别。两者使用 Codex 组的独立压缩规则,
Claude 使用自己的一组规则。两组只允许选择各自渠道库中的渠道,`provider_app` 保留旧配置的渠道所属库,
不复制渠道或 Key,也不改普通请求的自动渠道记忆或手动绑定;保存一组不会影响另一组的选择或版本号。
旧版共享配置在加载时拆为独立规则,保留原渠道、模型、Key 与池,下一次保存时一起落盘。
本地压缩支持 Responses / Chat 渠道,Anthropic-only 渠道明确返回协议不匹配。
原生压缩保持原端点和响应透传,需要上游本身支持 `/v1/responses/compact`;不会用普通摘要冒充
原生压缩结果。没有启用的全局压缩规则时保留原有主模型路由,不应用手动会话绑定。

**入口**:控制台左侧「压缩设置」(`#compact` 视图;旧 `#routes` 链接会归一到这里)。
Claude、Codex 分别选择压缩落点。直连上游的客户端不经过 MixRouter,不使用这些规则;
页面显示当前客户端是否接入路由。Codex 直连时只读展示跟随会话主模型与客户端配置,
隐藏并禁用独立压缩编辑。渠道协议兼容不代表上游允许 MixRouter 调用,只接受官方客户端的上游
不能仅凭 Responses 协议就当成可用的代理压缩渠道。

**专用模型 / Key**(接口 `GET /api/compact?app=claude|codex`, POST JSON 使用同名 `app`,
省略时默认 Claude)选择渠道、模型及该渠道的 Key,只替换本组旧备池,
**不修改另一组压缩选择、主模型和普通转发**。`GET /api/state` 的 `compact` 为 Claude,
`codex_compact` 为 Codex。渠道和模型列表随刷新更新,两组未提交的草稿分别保留。

- Key 默认「跟随渠道当前 Key」,选择固定 `key_id` 后**只影响压缩请求**,不改 `active_key`、槽位或
  普通转发。
- 固定 Key 只支持单渠道,不能与 `pool` 并用;Key 被删、停用、重复或不可用时返回
  `provider_key_unavailable_error`,不会悄悄改用当前 Key。下拉框只显示标签与 ID,不显示密钥。
- 单一目标被删后,`compactPublic()` 仍显示原渠道与 Key ID(`enabled: false`),让你能看见并修复
  失效绑定,而不是静默变成空。

**压缩上下文窗口**(接口 `GET/POST /api/compact/window`),改的是 Claude Code 磁盘配置里的
`autoCompactWindow`,可选**三层**:

1. 用户全局(`~/.claude/settings.json`,可用 `MIXR_CLAUDE_SETTINGS` 重定向)
2. 项目 `.claude/settings.json`
3. 项目本地 `.claude/settings.local.json`

项目层与本地层必须提供项目绝对路径;未提供时无法核对该项目的覆盖,界面显示的是磁盘设置,
**不冒充活会话实际窗口**。取值接受 `100k`–`1M` token 或 `auto`(`auto` 只删除所选层的
`autoCompactWindow` 键并继承,**不是关闭自动压缩**,也不清除环境覆盖)。

生效范围的边界(如实):

- `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 环境值优先;托管策略与 `--settings` 也可能覆盖;控件
  **无法清除环境覆盖**。
- 保存使用 `expected_revision` 防止覆盖已变更的配置,已有文件先留私有备份;外部写入与保存之间仍有
  极小的检查—替换竞争窗,**备份不是文件锁**。
- 保存**不会热改运行中的会话**;项目层设置须新开会话,或退出后在该项目目录用 `claude --continue`
  继续。
- 窗口值不是最终触发 token 数,还受客户端策略和模型上限影响;本控件不修改压缩禁用开关。

**存储位置**:压缩设置写在数据目录的 `routes.json` 里(旧版本也用它存通用规则)。
旧文件里的 `rules` / `default` 字段现在**只是不再执行的历史数据**;启动只读不写,不会因为
它们报错或删文件。但要注意:`routes.json` 仍是这个服务的活配置文件 —— 你在「压缩设置」里
保存、或服务正常退出时,会用内存里的归一化结果整体重写一次,旧规则里已废弃的条件
(`when.session` / `when.ua` / `when.token` 等)与顶层 `default` 不会写回。
想保留原文就先自行备份;不用、也不应该再往里手填规则。

> 压缩判据与窗口三层的完整说明见 [`reference.md`](reference.md#6-压缩设置与压缩窗口)。

---

## 9. 只读诊断(解释一条请求会去哪)

```bash
./mixctl explain claude claude-opus-5                      # 自然语言摘要
./mixctl explain codex gpt-5 --kind chat/completions       # 指定端点类型
./mixctl explain claude claude-opus-5 --session cc:完整会话键  # 为预览指定已有会话
./mixctl explain claude claude-opus-5 --json
./mixctl explain --input body.json                         # 文件名写 - 则读 stdin
```

预览 Codex 旧登记默认 ID 时,兼容映射沿用 §2 的**全部门槛**,不改变选择顺序。输入须显式提供
`context.ua`(该次请求的原生 Codex 标识)、`context.token`(本地路由凭据)与 `context.session`
(归一化后带 `cx:` 前缀的完整可靠会话键);本机受管配置与目录登记仍须符合要求。
裸 `./mixctl explain codex 旧默认ID` **不会命中兼容映射**,仍按精确登记模型判断;
预览不会自动填入本机凭据或伪造请求身份。

带凭据的输入用 `--input` 文件或 stdin,不要把凭据放进 argv 或 shell 历史。JSON 结构如下,
占位值须换成该次真实请求的值;输入文件按凭据文件保护(`0600`),不要公开贴出:

```json
{
  "app": "codex",
  "model": "registered-old-default-id",
  "context": {
    "ua": "codex_desktop/request-version",
    "token": "local-router-token",
    "session": "cx:full-session-id"
  }
}
```

```bash
./mixctl explain --input preview.json --json
./mixctl explain --input - --json < preview.json
```

三条边界最容易被误读:

- **只解释当前快照,不是承诺**。首选渠道是"此刻这条请求会落到哪",不保证上游成功。
  槽位后备池只给候选顺序,预览**不消耗**游标。
- **零副作用**。不写日志、不建会话、不发上游请求、不改槽位与游标。会话活动的 TTL/容量处理只在
  **副本**上进行,原会话表一个字节不动。
- **不回显敏感内容**。渠道字段走白名单(`id/name/model/models/wire_api/ua/enabled/slots`),
  `base_url`、`api_key`、`keys`、`active_key`、请求头原文一律不出现。展示数组有长度上限,
  触顶会在 `warnings` 与 `limits.arrays` 里注明**省略了多少**,不静默截断,也不用全空数组冒充
  "已经脱敏"。

错误分型与实跑对齐:`provider_disabled` / `wire_api_mismatch` / `no_route` 分别映射到实跑
`protoError` 的 `provider_disabled_error` / `wire_api_mismatch_error` / `no_route_error`。
`bad_app` / `bad_model` / `kind_app_mismatch` 是**预览专有**码,实跑里构造不出对应路径,故不加
`_error` 后缀。

排查会话相关的故障见 [`troubleshooting.md`](troubleshooting.md)。
