# DSH Agent-Native App Architecture

> **项目名称：DSH Slime（史莱姆架构）**
> **当前阶段：v0.1 架构与运行时基线**

本仓库提供一个面向 DSH 的 Agent-native 应用架构基线，包含 Slime 运行时、Part Contract、示例部件和通用语义浏览器内核。

## 核心命题

DSH 被定位为 **AI 操作系统**，插件被定位为这个操作系统中的 **软件**。

传统 AI 使用软件时，是在模仿人操作界面：

```text
用户意图 → AI 看屏幕、点按钮、填表单 → 软件界面 → 软件内部
```

Agent-native App 的方向是让软件把自己的内部状态和领域能力语义化地交给操作系统：

```text
用户意图 → 史莱姆编排语义能力 → 软件领域内核 → 状态变化与事件 → 持续反馈
```

软件不是给 AI 加一个侧边聊天框，而是被拆成可组合的语义部件；DSH 中一个系统级的“史莱姆”充当神经系统，把这些部件重新连接起来。界面退化为同一份语义状态的人类投影，不再是 AI 获取上下文的唯一通道。

## 架构一句话

> **领域内核是器官，语义能力是神经末梢，Slime 是神经系统，AI 是运动中枢，UI 是外显投影，MCP 是外接设备的标准插口。**

## 文档导航

- [01 核心概念](docs/01-core-thesis.md)：为什么这样定位、机器人比喻的技术映射、核心概念与原则。
- [02 系统架构](docs/02-architecture.md)：Slime、部件、上下文/动作/事件总线、运行流程、安全和演进路径。
- [03 部件契约](docs/03-part-contract.md)：部件必须暴露什么、如何查询、如何执行动作、如何反馈变化。
- [04 架构决策](docs/04-decisions.md)：已接受的决策、被否决的路线及待验证问题。
- [05 DSH 接入现实](docs/05-dsh-integration.md)：DSH 0.4 的 Cordis 插件模型、可落地的接入点与需要内核升级的部分。
- [部件清单 Schema](spec/part-manifest.schema.json)：Part Manifest 的机器可校验形式。

## 已固化的边界

- DSH 是操作系统，不是某个 IM 的壳。
- 插件是软件，不是机器人或聊天窗口。
- AI 直接读取软件内部的语义状态，不靠 OCR、截图、DOM 抓取或 iframe 读取。
- UI 与 AI 使用同一份状态源；UI 不是第一入口，也不是事实源。
- 史莱姆必须处于 DSH 官方基础组合中，作为唯一保留的全局 Slime 服务存在；不能只是可随意并存的普通市场插件。
- 部件按领域边界拆分，不按按钮或单个函数拆成碎片。
- 软件内部规则、事务和权限保持确定性；AI 负责组合，不重新发明业务规则。
- MCP 只是外部适配协议，不是 AI OS 的内部神经系统。
- 高风险动作必须经过权限、确认和审计，默认不自动回复、不自动发送、不自动付款。

## 当前状态

v0.1 已落地第一段可运行纵切：

- `dsh-slime` Host bundle：注册全局 `ctx.slime` 服务，并暴露 `slime_list_parts`、`slime_read_context`、`slime_search` 三个模型只读工具，以及受控命令工具 `slime_invoke`。
- `SlimeRuntime`：部件注册与发现、`focus`/`query`/`snapshot`/`search`/`context`、命令调用、权限校验、审批门禁、幂等键、版本冲突检测、事件日志与订阅。
- 持久化事件日志：`JsonlEventStore` 将已提交事件追加写入 JSONL；可通过 `SlimeRuntime` 的 `eventStore` 或 Host 配置 `eventLogPath` 启用。写入失败会作为 warning 返回并保留内存事件；当前是追加式审计日志，不自动恢复部件状态或 `seq`。
- 运行日志：独立 `RunJournal` 记录运行、计划版本、步骤状态、重试次数、输入摘要、审批/对象/事件引用和补偿状态，支持暂停、恢复、取消与 UI 投影；`JsonlRunStore` 支持追加写入与重启恢复，Host 可用 `runLogPath` 启用。完整运行日志不进入模型上下文。
- Part Contract 校验：Manifest、ObjectRef、输入/输出/事件 schema、查询/命令语义、权限与风险约束；高风险命令必须声明审批要求。
- `notes` 示例部件：版本化对象、查询、创建/更新/删除命令、幂等执行和领域事件；删除属于高风险动作并要求显式审批。
- `browser` 通用语义浏览器内核：管理 tab、导航历史和版本化语义页面，读取文本、链接、表单控件与表单元数据，提供 `browser.fill` / `browser.select_option` / `browser.click` / `browser.submit_form` 等通用交互能力；所有交互只接受语义 `elementId` / `formId`，不暴露 CSS selector 或脚本执行。密码值、Cookie 值与隐藏表单字段不会进入模型结果或事件，隐藏字段只用于真实表单提交。页面与外部内容统一标记为不可信，`browser.click` / `browser.submit_form` / `browser.close_tab` 需要审批；`coverage: partial` 表示它覆盖语义读取与常规表单流程，但不追求像素级渲染或浏览器扩展生态。
- 浏览器 session/适配器：默认 HTTP 会话自动维护 Cookie、跟随重定向并支持 GET/POST 表单编码；可注入 `session`（`load` / `submitForm` / 可选 `click`、`fill`、`selectOption`、`goBack`、`goForward`）或自定义 loader。`adapter: cdp` 默认使用持久 `createCdpBrowserSession` 同步真实页面与历史；`createCdpBrowserLoader` 保留只读加载模式。另提供 `createWebContentsBrowserLoader` 对接宿主注入的 WebContents。
- 跨部件流程：`notes` + `browser` 聚合上下文，跑通 `browser.open_url` → `notes.create_note` → 审批后 `browser.close_tab` 的事件链，并验证 saga 失败时按逆序补偿 `notes.delete_note` / `browser.close_tab`。
- 模式对照基准：`scripts/compare-modes.mjs` 用同一任务比较传统 DOM/UI 自动化与 Slime 语义内核，统计调用次数、模型可见字节、文本信噪比、审批、事件、版本化引用、DOM 漂移恢复和失败补偿。
- 真实浏览器对照：`scripts/compare-cdp.mjs` 通过 `src/parts/cdp-pipe.js` 的 CDP pipe 控制真实 Edge，并用 `Fetch` 拦截回填离线夹具，复跑同一组对照场景。
- 真实模型对照：`scripts/compare-real-model.mjs` 用同一任务、同一夹具和同一模型路由，分别通过传统 DOM/UI 工具面与 Slime 工具面运行 DSH headless Agent，并汇总真实 token、工具调用、审批、事件、引用、观测字节和耗时。
- 模型面向投影：`createSlimeTools` 向模型返回紧凑能力卡、语义结果和事件摘要；`slime_list_parts`、`slime_read_context`、`slime_search` 与 `slime_invoke` 均使用单行紧凑 JSON，完整契约、对象状态、运行日志与事件审计数据仍保留在运行时。
- 条件路由：Host 通过 `systemPrompt.section` 注入极简 Slime routing 指引，动态列出当前已注册部件域（如 `notes:note`、`browser:tab/page`）。只有用户任务直接涉及这些域或对象时，才引导模型调用 `slime_list_parts` 与相应 Slime 工具；无关的编码、文件、shell、web 搜索和聊天任务明确不引导，避免误触发。
- DSH 审批闭环：`slime_invoke` 在执行需要确认的命令前调用 `ctx.approval.request()`，仅在 `allowed-once` 后执行；拒绝、取消或审批通道不可用时失败关闭，命令不执行。审批在 Agent 开放轮次内完成并写入 DSH 会话审计。
- 最小 Client UI 投影：`client.js` 通过 DSH `sidebar.panellist` 与 `main` slot 注册只读 Slime 面板，经 `connection.rpc` 的 `/slime` 通道读取 `runtime.uiSnapshot()`，展示运行进度、计划步骤、重试/失败、补偿状态、部件与事件游标；面板每 3 秒刷新，不包含写操作。
- 当前运行时和浏览器部件状态为内存实现；事件日志与运行日志已支持 JSONL 持久化，最小 Client UI 投影已接入；部件状态恢复、UI 交互控制（暂停/取消/重试/接管/回退）以及 Agent 轮次之外的后台审批仍待接入。
- DSH 桌面现有的 WebContents 桥接位于 Client 渲染层，未暴露给 Host 插件；浏览器部件在 Host 侧可通过 CDP 或自定义 loader 接入，WebContents 适配器留给宿主注入。

### 本地测试

```powershell
node --test tests/*.test.mjs
```

### 真实浏览器 CDP 冒烟

```powershell
node scripts/cdp-smoke.mjs
```

Windows 下也可以用 `npm.cmd run smoke:cdp`。脚本会启动本机 Edge/Chrome 的 headless 实例，打开本地测试页，并通过 CDP 验证 `browser.open_url` → `browser.read_page` → `browser.navigate` → `browser.go_back` 以及对应事件。可用 `--browser <path>` 指定浏览器，`--endpoint <url>` 连接已启动的 CDP 端点；受限环境需要关闭 Chromium 沙箱时使用 `--no-sandbox`。

如果当前终端限制 localhost 连接，请在普通 PowerShell 中运行该命令。

### 模式对照实验

```powershell
node scripts/compare-modes.mjs
node scripts/compare-cdp.mjs
```

`compare-modes.mjs` 在确定性进程内夹具上比较传统 DOM/UI 工具面与 Slime 语义工具面的调用次数、模型可见载荷、审批、事件、失败补偿和 DOM 漂移恢复；`compare-cdp.mjs` 通过真实 Chromium/Edge 的 CDP 会话复核同一组场景。

Windows 下也可以使用 `npm.cmd run compare:modes` 和 `npm.cmd run compare:cdp`。默认输出到终端；需要保存完整报告时使用脚本的 `--json` 或 `--report` 参数，并自行写入未纳入版本控制的目录。

真实模型对照脚本 `scripts/compare-real-model.mjs` 也包含在仓库中，用于在隔离的 DSH headless profile 中运行同一任务。调用方需要自行准备 DSH CLI 与模型凭据；仓库不包含模型路由、密钥或私有实验数据。使用 `--help` 查看参数。

### 安装到本机 DSH

```powershell
$dsh = "<path-to-dsh-cli>"
& $dsh --profile slime-dev --from-default-profile web --dump-config
& $dsh plugin --profile slime-dev add .
& $dsh --profile slime-dev --dump-config
```

`--dump-config` 应包含 `slime`、`slime-part-notes` 与 `slime-part-browser`。

可在 Host 配置中设置 `eventLogPath` 启用 JSONL 事件日志，设置 `runLogPath` 启用 JSONL 运行日志。Client 面板通过 `/slime` RPC 读取只读投影。

本地 bundle 与官方 base bundle 的运行时加载契约相同；官方收录解决的是默认分发、版本治理和可信边界，不是本地能否运行的前提。

下一步：

1. 在只读投影基础上接入受控交互：暂停、恢复、取消、重试、人工接管与回退，并保持运行日志和部件状态同源。
2. 优化能力发现成本：按会话/部件缓存紧凑能力目录，或支持按任务相关能力筛选。
3. 在普通终端补跑 `node scripts/cdp-smoke.mjs` 的 WebSocket 端点路径，并根据结果补齐隔离策略。
4. 验证官方 base bundle 形态与治理要求。

## 不在范围内

- 复刻 IM 机器人、内嵌网页或像素级通用浏览器客户端外壳（语义内核覆盖通用网页读取与表单交互，不追求渲染或扩展生态）。
- 让 AI 通过模拟点击、输入和滚动来使用软件。
- 把完整聊天记录一次性塞进提示词。
- 以 MCP Server 集合替代软件领域内核。
- 默认监听全部私人会话并自动对外发送消息。

