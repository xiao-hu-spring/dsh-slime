# 05 DSH 接入现实

> 调研对象：DSH 0.4.0-rc.2（桌面发行包）
> 状态：实现约束记录，不改变 01-04 的架构目标，但决定其落地顺序。

## 1. 当前 DSH 是什么结构

DSH 以 Cordis 插件树组织产品：

- 模型适配器、工具注册表、会话日志、Agent loop、持久化、沙箱、审批、UI 等全部是插件。
- 没有独立的需要打补丁的“特权内核”。扩展方式是把插件挂载到同一棵树上。
- Profile 由基础 bundle、应用模式 bundle、已安装外部 bundle 和用户 patch 按层组合。
- 插件通过共享 `Context` 注册服务、订阅类型化事件，并用 effect 保证卸载时撤销注册。
- 服务依赖通过 `inject` 声明；提供方未就绪时消费插件等待，提供方卸载时消费插件随之卸载，恢复后重新挂载。

这带来一个重要结论：

> **DSH 中的“OS 级”是官方基础组合中的运行角色，不是普通插件自动取得的权限等级。**

## 2. 在不修改 DSH 内核的前提下能做什么

### 2.1 Slime 作为官方 bundle

Slime 可以实现为一个带 Host 与 Client 两部分的 DSH bundle：

```text
dsh-slime/
  package.json
  cordis.patch.yml
  src/host/index.ts         Node/Cordis Host 插件
  src/client/index.tsx      Web Client UI 插件
  src/contract/             Part Contract 类型与校验
```

`package.json` 通过 `dsh.bundle.patch` 声明组合补丁。官方基础组合包含 Slime 后，它就可以在每个标准 profile 中默认存在。

### 2.2 注册全局服务

Host 侧以 Cordis `Service` 注册保留名称：

```ts
export class SlimeService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'slime')
  }
}
```

其他部件声明 `inject: ['slime']`，在依赖就绪后注册 Manifest、能力、上下文提供者和事件订阅。Slime 停止时这些部件自动等待；Slime 恢复后重新开始，不需要私有生命周期协议。

### 2.3 接入 DSH 核心能力

Slime 可以直接消费 DSH 已有的服务与扩展点：

- **Agent / Session**：通过 `ctx.agents`、`ctx.sessions` 和 `agent/*`、`session/event` 观察会话与轮次。
- **工具**：通过 `ctx.tools.register()` 将 Slime 能力或元工具暴露给模型，并利用 `tools/pre-execute`、`tools/post-execute` 和 `tools/result`。
- **上下文**：通过 `agent.inject()`、`ctx.systemPrompt` 或前向步骤产生的上下文加入模型可见信息。
- **审批**：通过 `ctx.approval` 接入 DSH 的用户审批链和审计事件，而不是自建第二套确认机制。
- **命令与后台任务**：通过 `ctx.commands`、`ctx.jobs` 等提供人类入口和长任务。
- **UI**：通过 `ctx.slots` 注册 Slime 面板、上下文卡片、审批视图和运行轨迹；部件 UI 作为独立投影注册。
- **凭据与存储**：使用 DSH 凭据/持久化服务，或由部件私有保存，不进入语义上下文。

### 2.4 部件如何接入

第一方部件以独立 DSH bundle 或官方组合中的插件条目存在，声明：

- Part Manifest 与能力 schema。
- `inject: ['slime']`。
- 向 Slime 注册的 Context/Query/Command/Event 实现。
- 可选的 UI projection。
- 可选的 MCP/外部 API 适配器。
- 浏览器部件通过可插拔 loader/session 对接宿主：HTTP 会话用于语义抓取、Cookie 复用与标准表单提交；CDP 持久会话为每个语义 tab 维护真实页面并执行通用的填充、选择、点击、提交和历史操作；WebContents 由桌面宿主注入隐藏且沙箱化的页面工厂。

部件可以独立启停，但受 Slime 的注册、权限、审批和运行记录约束；不能自行取得 DSH 外部权限。

## 3. 当前 DSH 缺少什么

以下能力不能直接由普通插件代替，需要 Slime 先自建，或由 DSH 内核补充：

### 3.1 通用 App Registry 与焦点总线

DSH 已有 Agent、会话、工作区、UI slot 等原语，但没有现成的“任意 App 注册表”和跨 App 的通用焦点/选中状态服务。Slime 可以把 `PartRegistry` 和 `ContextRegistry` 作为自身服务实现，UI 主动上报当前部件与对象选择。

如果希望“AI 始终知道用户当前所在 App 和对象”成为操作系统保证，最终应由 DSH 内核提供通用焦点 seam，而不是依赖每个部件自律。

### 3.2 插件特权与强制隔离

DSH 没有按插件分级的权限沙箱。所有插件代码位于同一宿主信任域，服务注册、事件监听和 Host API 访问没有硬性的“系统插件 / 普通插件”区别。

因此：

- Slime 作为官方基础 bundle 可以获得默认加载、唯一服务、官方更新和稳定组合位置。
- Part Contract 的权限校验是架构约束与审计规则，不是不可绕过的沙箱。
- 若需要技术强制的部件隔离、系统服务专属权限或第三方插件不可拦截，必须修改 DSH 内核或进程隔离模型。

### 3.3 后台动作审批

DSH 的 `ctx.approval.request()` 要求请求所属 Agent 处于开放轮次，审批对会写入会话日志。这意味着：

- 由用户发起、在 Agent 轮次内执行的 Slime 动作，可以直接复用 DSH 审批。
- 与 Agent 轮次无关的后台自动化动作，没有现成的审批路径；要么通过 `followup` 建立会话轮次，要么由 DSH 内核增加系统级审批/运行载体。

当前实现：`slime_invoke` 在调用声明了审批要求的命令前，通过 `ctx.approval.request()` 发起一次一票审批；仅 `allowed-once` 继续执行，`rejected` / `cancelled` / `unavailable` 均失败关闭，命令不执行。审批请求携带 `agent`、`toolName`、`callId`、`reason` 和调用方 `signal`，审计记录留在 DSH 会话日志中。

### 3.4 长流程持久化与运行载体

DSH 的会话日志适合模型可见事实、审批和审计，但 Slime 的运行日志、重试、补偿和计划状态还需要独立持久化，避免污染模型 transcript。Slime 可以先使用自己的存储适配器，但产品化时应评估是否使用 DSH 持久化子系统和 Job/运行载体。

当前实现：`SlimeRuntime` 可注入 `eventStore`，`JsonlEventStore` 将已提交事件追加写入 JSONL，Host 可用 `eventLogPath` 启用；写入失败会作为 warning 返回并保留内存事件。运行层新增独立 `RunJournal`：记录 runId、意图、会话、计划版本、步骤状态、输入摘要、幂等键、审批/对象/事件引用、重试次数、错误和补偿状态，支持暂停、恢复、取消与计划更新；`JsonlRunStore` 以 JSONL 追加保存每次运行快照并在启动时按 runId 取最新状态恢复，Host 可用 `runLogPath` 启用。完整运行日志只供 Host 与 UI 查询，不进入模型 transcript。事件日志仍是追加式审计日志，不自动恢复部件状态或 `seq`；运行日志只恢复运行层状态，不重放部件私有状态。

### 3.5 Host 与 Client 的语义桥

Slime 的 Host 服务拥有部件状态和能力注册；Web Client 的 UI 需要调用它、订阅状态变化并显示审批。这需要 Host/Client 插件与 DSH 的 API/RPC/会话流衔接，不能只靠 React 本地状态。

当前实现：Host 在 `connection` 与 `webServer` 就绪后通过 `connection.rpc.handle('/slime', ...)` 暴露只读 RPC 方法 `snapshot`、`run`、`runs`、`events`；Client 在 `sidebar.panellist` 与 `main` slot 注册最小只读 Slime 面板，通过 `connection.rpc.call('/slime', ...)` 每 3 秒拉取 `runtime.uiSnapshot()`，展示运行进度、计划步骤、重试/失败、补偿状态、引用数量、部件能力与事件游标。该桥接不依赖额外 Typert 依赖，也不引入 React 本地事实源。面板尚未提供暂停、取消、重试、接管和回退写操作，也未实现服务端推送。

模型侧不设全局 Slime 模式。Host 通过 `systemPrompt.section` 注入极简条件路由：只在提示中列出当前已注册部件及其对象域（例如 `notes:note`、`browser:tab/page`），并要求模型仅当用户任务直接涉及这些域时才调用 `slime_list_parts` 与 Slime 工具；无关的编码、文件、shell、web 搜索和聊天任务不触发 Slime。未注册任何部件时该 section 返回空字符串。

## 4. 如何“提升到 OS 级”

### 阶段 A：功能级 OS 接入（当前即可做）

1. 将 Slime 打包为官方基础组合会加载的 bundle，而不是市场中的普通单插件。
2. 注册唯一保留服务 `ctx.slime`，使用 `inject` 管理与其他部件的关系。
3. 接入 DSH 的 Agent、Tools、Approval、Session、Slots，做到：
   - 模型能通过 Slime 观察上下文和调用部件能力。
   - 用户能在 DSH UI 中看到上下文、计划和审批。
   - 每个动作有权限、审计、幂等和事件反馈。
4. 以 `notes` 与自建浏览器语义内核两个部件验证闭环。

这个阶段不需要改 DSH 核心代码，但仍需修改官方基础组合与分发内容，不能只做成第三方插件。

### 阶段 B：治理级 OS 接入（需要内核/官方产品能力）

当验证成立后，再决定哪些能力上移：

- 通用 App/Part Registry 与焦点上下文。
- 跨日志、跨会话的 Slime 运行载体与持久化。
- 系统级审批/后台运行入口。
- 保留服务所有权、系统插件签名和可信分发。
- 需要技术强制时的插件权限/隔离模型。

只有完成这一层，Slime 才不只是“一个很强的插件”，而是 DSH 产品的操作系统级能力。

## 5. 本机测试与官方收录的区别

### 5.1 本机可以直接测试

DSH 没有“只有官方收录的插件才能运行”的运行时白名单。外部 bundle 会被 profile 的 `dsh.profile.bundles` 直接列入插件树；本机 `desktop` profile 当前也已经加载了多个第三方 bundle。

本地开发可以使用以下路径：

1. 在仓库中提供标准 bundle 包：`package.json` 声明 `dsh.bundle.patch`、Host 入口、可选的 `dsh.client` 与 Client 入口。
2. 使用内置 CLI 创建隔离测试 profile，并把本地目录以链接方式安装：

   ```sh
   dsh plugin --profile slime-dev add ./dsh-slime
   dsh --profile slime-dev --dump-config
   dsh --profile slime-dev
   ```

   测试 profile 默认以 `@deepseek-ai/dsh-base` 作为第一个 bundle，本地 Slime bundle 追加在其后。需要 Web UI 时，从默认 `web` profile 创建测试 profile，或直接在 `desktop` profile 中测试。

3. 需要挂到桌面 UI 时，将同一个本地 bundle 安装进 `desktop` profile，再重启桌面应用即可看到 Host 与 Client 插件效果。
4. 快速迭代阶段也可以用 `--patch <overlay.yml>` 直接加载本地源文件，不先安装包；调试配置树时使用 `--dump-config`。

DSH 桌面版随发行包提供 CLI；未设置 `DSH_HOME` 时，profile 位于 DSH 的默认 home 目录下。

### 5.2 “官方 base bundle”与本地 bundle 的差别

- **运行契约相同**：本地 bundle 与随附 bundle 都按 Cordis 插件方式加载，同样可以注册 `ctx.slime`、消费核心服务、注册工具、监听 Agent 事件和占用 UI slot。DSH 没有需要特殊 flag 才能进入的“基础层代码路径”。
- **层位置可模拟**：本地测试 profile 可以让本地 bundle 紧接在 `@deepseek-ai/dsh-base` 之后；Slime 与其他部件主要依靠 `inject` 和保留服务名协调，不依赖严格启动顺序。
- **官方收录提供的是分发与治理**：默认随产品加载、官方名称与版本、统一升级、可信来源、不可被普通市场插件替代，以及最终进入官方产品组合的承诺。它不是本地能否运行的前提。
- **真正的 OS 级治理仍需产品化**：本地 bundle 能验证功能闭环，但不能自动获得跨插件强制权限或内核保证。需要把这些要求上移 DSH 内核时，再走官方收录和内核变更流程。

因此，不必等官方收录才能开发和自用；只需要在验证成功后，决定是否把 Slime bundle 官方化为基础组合组件。

## 6. 推荐落地顺序

1. 先做 Slime 官方 bundle 与保留服务。
2. 做 Part Contract 类型、校验器和契约测试。
3. 做最小 Host 服务：注册部件、读取上下文、执行命令、消费事件。
4. 与 DSH `tools`/`agents`/`approval` 接通，跑通一个轮次内的确认执行闭环。
5. 接 Client slots 和焦点上报，让用户能看到并选择当前上下文。
6. 用 `notes` 与自建浏览器语义内核验证跨部件工作流、审批与 saga 补偿。
7. 再评估哪些通用能力上移 DSH 内核，避免过早增加平台复杂度。

## 7. 结论

- **能实现功能上的 OS 级 Slime**：DSH 的 Cordis 服务、事件、Agent、工具、审批和 slots 已足够支撑一个原型。
- **不能仅靠普通市场插件实现治理上的 OS 级**：DSH 没有特权插件层，外部插件不能保证默认加载、唯一服务和强制隔离。
- **正确的提升路径**：官方基础 bundle → 保留服务与核心流水线集成 → 验证使用闭环 → 按需上移内核 seam 和治理能力。
- **不需要等待官方收录才能本机测试或自用**：本地 bundle、链接安装、隔离 profile 和桌面 profile 都可以直接加载 Slime；官方收录解决的是默认分发和产品治理。

