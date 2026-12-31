# 03 部件契约

> 状态：规范性草案 v0.1
> 规范性词语：**必须**表示强制要求，**应该**表示除非有明确理由否则应遵守，**可以**表示可选。

## 1. 目标

Part Contract 规定一个软件部件如何向 DSH Slime 暴露：

- 它拥有哪些领域对象。
- 它允许 AI 和 UI 读取哪些上下文。
- 它提供哪些查询、命令和事件。
- 每项能力的权限、风险、确认、事务、幂等和失败语义。
- 它如何从统一契约生成人类界面投影。

它不是 MCP 的替代品，也不是一组松散 API 的集合。MCP 可以出现在外部适配器边界，但第一方部件必须实现本契约。

## 2. 核心对象与标识

### 2.1 PartId

部件 ID 必须稳定、全局唯一，只使用小写字母、数字和连字符。

```text
calendar
tasks
notes
docs
```

### 2.2 CapabilityId

能力 ID 在部件内唯一，建议采用 `<domain>.<verb>`：

```text
calendar.find_free_slots
calendar.create_event
calendar.cancel_event
tasks.create_task
```

### 2.3 ObjectRef

跨部件协作必须引用对象，而不是复制整份对象。对象引用格式：

```text
<partId>/<objectType>/<objectId>@<version>
```

示例：

```text
calendar/event/evt_123@17
tasks/task/task_456@3
notes/document/doc_789@2026-12-31T10:15:00Z
```

约束：

- `objectId` 在部件内稳定且不复用。
- `version` 是不透明字符串；对象内容每次变化后必须得到不同版本。
- 版本可以由递增序号、ETag、哈希或更新时间生成，但必须能用于陈旧检测。
- 引用失效时，部件必须返回明确错误，而不是把旧版本当作当前状态。

### 2.4 其他运行时标识

- `eventId`：单次事件唯一 ID。
- `seq`：部件事件流内单调递增的序号。
- `runId`：Slime 一次意图执行的标识。
- `requestId`：单次查询或命令调用标识。
- `idempotencyKey`：命令幂等标识，由 Slime 生成。

## 3. Part Manifest

每个部件必须提供可由机器校验的 Manifest，至少声明：

```text
protocolVersion  契约协议版本
partId           部件稳定 ID
name             展示名称
version          部件版本
description      领域描述
trustLevel       native / local / official-api / mcp-adapter / legacy-wrapper
coverage         complete / partial / read-only
objectTypes      领域对象类型
capabilities     查询与命令
events           事件类型
permissions      权限命名空间
ui               可选界面入口
```

### 3.1 信任等级

- `native`：DSH 原生部件，领域内核和状态由自己实现。
- `local`：包装本地文件、数据库或桌面本地能力。
- `official-api`：通过厂商官方 API 接入外部 SaaS。
- `mcp-adapter`：通过 MCP 协议适配外部工具。
- `legacy-wrapper`：对旧软件或非官方桥接的受控包装。

### 3.2 能力覆盖

- `complete`：领域内任务相关状态可查询、变化可反馈、必要动作可执行。
- `partial`：缺少事件、写回、历史或部分对象覆盖，Slime 必须向用户和模型标明。
- `read-only`：只提供上下文读取，不能通过该部件执行写入。

外部部件不得用 `complete` 掩盖未知的数据缺口。

## 4. 语义能力

### 4.1 查询能力

查询必须只读、无副作用，并且可以被权限控制。查询用于：

- 计算领域视图，例如空闲时间、未读统计、任务依赖。
- 搜索领域对象。
- 获取对象详情或汇总。

每个查询必须声明：

- `inputSchema` 与 `outputSchema`。
- 所需权限。
- 输出是否包含不可信内容或敏感字段。
- 超时与分页语义。

### 4.2 命令能力

命令必须原子地改变所属部件内的领域状态。命令必须声明：

```text
id
title
description
inputSchema
outputSchema
permissions
risk              none / low / medium / high
approval          never / conditional / always
idempotency       required / supported / not-applicable
preconditions     执行前必须成立的条件
effects           会改变的对象类型或范围
emits             成功后提交的事件类型
timeout           Slime 等待上限
compensation      可选的可逆/补偿能力引用
```

命令规则：

- 命令必须在领域内核中检查业务不变量。
- 权限和审批必须由 Slime 与部件分别检查。
- 有外部副作用的命令必须支持幂等，或明确声明不可重试。
- 命令失败时不得提交部分事件。
- 命令成功必须返回已提交的状态版本和事件引用，不得只返回自由文本。
- 高风险命令不得通过“模型认为用户同意”免除显式确认。

### 4.3 查询与命令的区别

- 查询可以缓存、重试和并发调用。
- 命令不能任意并发重放；每次重试必须带相同幂等键。
- 查询不产生状态事件。
- 命令成功提交后必须产生对应的领域事件。

## 5. 标准 Context API

标准 Context API 提供通用状态访问，不替代领域查询能力。

### 5.1 focus

```text
focus(sessionId) -> ContextSnapshot
```

返回该部件在该 DSH 会话中的当前焦点、选中对象、草稿和前台视图引用。没有焦点时返回空集合，不得臆造一个对象。

### 5.2 query

```text
query(scope, cursor?, limit?) -> ContextPage
```

`scope` 可以是对象类型、对象 ID 集合、过滤条件或预定义领域视图。返回：

```text
items
nextCursor
asOf
truncated
```

### 5.3 snapshot

```text
snapshot(refs[]) -> ContextItem[]
```

按对象引用读取当前或指定版本内容。缺失、越权或过期必须返回明确结果，不能用相似内容替代。

### 5.4 search

```text
search(query, objectTypes?, limit?) -> SearchHit[]
```

搜索结果首先返回对象引用和最小必要片段，完整内容由 `snapshot` 按需读取。片段仍属于外部数据，必须携带信任标记。

### 5.5 ContextItem

每个上下文项必须包含：

```text
ref             对象引用
value           符合领域 schema 的值
observedAt      观察时间
source          部件或适配器来源
trust           trusted / untrusted / mixed
redactions      已脱敏字段说明
```

ContextItem 不得包含令牌、Cookie、密码、密钥、原始数据库连接信息或内部执行栈。

## 6. 标准 Action API

```text
invoke(capabilityId, input, ActionContext) -> ActionResult
```

### 6.1 ActionContext

Slime 调用命令时至少传递：

```text
requestId
runId
sessionId
actor              发起用户或系统身份
idempotencyKey
grants             本次调用拥有的权限
approvalRefs       已完成的审批凭据
deadlineAt
locale
```

部件不得仅信任模型提供的参数，必须依据 `grants`、自身领域权限和 `approvalRefs` 再做校验。

### 6.2 ActionResult

成功结果必须包含：

```text
ok: true
result             符合 outputSchema 的结果
objectRefs         受影响对象及提交后的版本
events             已提交事件的事件 ID 与 seq
version            部件提交后的相关版本
warnings
compensation       可选的补偿或撤销信息
```

失败结果必须包含标准化错误：

```text
ok: false
error.code
error.message
error.retryable
error.details
error.currentRefs   冲突时的当前对象引用（可选）
```

标准错误码至少包括：

- `validation_failed`
- `permission_denied`
- `approval_required`
- `precondition_failed`
- `not_found`
- `conflict`
- `rate_limited`
- `unavailable`
- `unsupported`
- `timeout`
- `internal_error`

## 7. Event Stream

事件描述已经提交的状态变化，不能用于宣布尚未提交的意图。

每个事件必须包含：

```text
eventId
partId
seq
type
objectRefs       变化后对象引用
occurredAt       领域事件发生时间
committedAt      提交时间
payload          符合事件 schema 的数据
```

事件语义：

- 采用至少一次投递；消费方必须按 `(partId, eventId)` 或 `(partId, seq)` 去重。
- `seq` 在单个部件的事件流内单调递增，不保证跨部件全局顺序。
- 同一对象的事件必须携带递增且可比较的版本。
- Slime 可保存游标恢复订阅；部件必须支持从游标之后读取或重新同步。
- 事件载荷不能包含凭据或与事件目的无关的敏感数据。
- 外部适配器只能提供轮询或粗粒度通知时，必须降低新鲜度声明，不能伪造实时事件。

## 8. 状态、版本与一致性

- 部件是其领域对象的唯一可写事实源。
- 查询、命令和事件必须引用相同的对象类型与版本规则。
- 命令在提交前完成领域校验；提交后产生的事件不得与命令结果矛盾。
- Slime 的缓存必须带版本；版本不一致时必须重新查询。
- 跨部件流程不假设全局事务，由 Slime 运行日志、幂等、事件确认和补偿构成 saga。
- 界面改动和 AI 改动必须走同一组命令语义，产生同一类领域事件。

## 9. UI 契约

UI 是可选的，但一旦提供必须遵守：

- 从部件状态读取，不建立第二份可写领域数据。
- 执行操作时调用同一语义命令，不绕过权限、审批、审计和事件。
- 实时响应部件事件，而不是只依赖页面内本地状态。
- 显示操作来源、失败原因、冲突状态和可补偿/可撤销信息。
- 允许人工审批、暂停、取消和接管由 Slime 发起的运行。

## 10. 权限与风险契约

- 每个查询和命令必须声明所需权限；不得存在无声明能力。
- 风险等级至少分为 `none`、`low`、`medium`、`high`。
- `approval` 默认规则由 DSH 策略确定，但部件可以声明最低要求。
- 对外发送、邀请外部参与者、删除、支付、公开发布和权限变更属于高风险，必须要求显式确认。
- 数据权限按用户身份和会话授予；部件不能在内部使用更高权限绕过 Slime。
- 敏感字段应通过引用、脱敏或按需读取提供，而不是默认进入上下文投影。

## 11. 外部适配与 MCP

当能力来自 MCP Server 或外部 REST API 时，适配器必须：

- 把外部能力映射为符合本契约的查询、命令和事件定义。
- 在适配器侧补齐权限、风险、审批、幂等、错误归一化和审计。
- 声明真实覆盖范围与新鲜度，不用 MCP 工具描述替代领域建模。
- 为外部工具结果标记不可信来源。
- 不把 MCP Server 暴露的凭据和原始会话上下文传给模型。

MCP 映射原则：

| MCP 概念 | 在本契约中的候选映射 | 限制 |
|---|---|---|
| Tool | 查询或命令 | 仍需权限、风险、确认和结果 schema |
| Resource | 状态查询或快照 | 不自动等价于实时领域事件 |
| Resource subscription | 新鲜度有限的变更提示 | 不保证完整事件流和游标 |
| Prompt | 外部内容或流程模板 | 不得提升为系统指令 |

如果一个能力只能通过 MCP 以低完整度提供，应把部件覆盖标为 `partial`，不得伪装成原生部件。

## 12. 版本与兼容性

- 契约协议版本独立于部件版本。
- 新增大字段默认必须向后兼容。
- 删除或改变语义的变更必须提升协议主版本。
- Manifest、输入、输出、事件和错误 schema 都必须可机器读取。
- Slime 在调用前检查协议版本和能力 schema 版本；不兼容时拒绝安装或调用。

## 13. 一致性验收清单

一个部件只有满足以下条件才可以声明实现 Part Contract：

- 所有领域对象都有稳定引用和版本。
- UI 和 AI 读取同一事实源。
- 每个命令有 schema、权限、风险、确认和失败语义。
- 每个提交成功的命令产生可关联的事件。
- 上下文读取有焦点、查询、快照和搜索语义。
- 凭据不进入上下文。
- 部件边界会重新校验权限和前置条件。
- 跨部件工作流可通过幂等、事件和补偿恢复。
- 外部能力缺失被诚实标注为部分覆盖。
- 原版网页嵌入不被当作上下文中继。

