# 超融（SuperFusion）· DSH Go 原生插件设计

日期：2026-12-26
状态：已确认（用户 2026-12-26 批准）
工作目录：`$DSH_HOME/dsh-go/plugins/local-superfusion`（DSH_HOME 默认 `~/.dsh`）

## 意图

把 `dsh-model-fusion` 的 **Lead / Sidekick 分工**，用 DeepSeek **Super-agent** 的思路改造成一个能在 DSH Go 手机上用的原生插件：

- **Lead（Router）**：强模型，负责研判、写简报、审查，不接触工具。
- **Sidekick（Worker）**：便宜模型，在独立会话里读写文件、跑命令、交报告。
- **Router / Worker 双层**：Router 决定接不接、怎么派、是否验收；Worker 只执行。
- **事件驱动与定时**：手动触发之外，可按计划自动产生任务。
- **跨会话持久任务**：任务、简报、报告、审查和进度存在磁盘上，重启后可继续。
- **明确授权**：定时任务默认只记录；只有用户显式打开“允许执行”后，才真的启动 Worker。

目标不是复刻网页版 Fusion，而是给手机一个随时能看、能控制、能追责的轻量“模型融合 + 常驻任务”入口。

## 已由用户确认的选择

| 问题 | 选择 |
|---|---|
| 入口形态 | 原生面板 + 输入框上方胶囊 |
| 底层实现 | 独立轻量实现，不依赖 `dsh-model-fusion` 的运行时 |
| Super-agent 优先项 | Router/Worker 双层、事件驱动与定时、跨会话持久任务、明确授权 |
| 触发来源 | 手动（聊天/胶囊/面板）+ 定时任务 |
| 默认模型 | 不预设，用户在面板里自选 |
| 交付 | 直接装进这台手机并验证；同时打包到 `/sdcard/Download/DSH-Go/` |

## 现状与约束

- 本机：DSH `0.3.0-rc.2`，DSH Go App `2.3.3`，原生桥 `0.5.0`，Node `24.22.3`。
- 已安装的 `dsh-model-fusion` `0.2.14` 提供 Lead/Sidekick 模型对、验收/返工、SQLite 状态和网页/桌面设置页。它的运行环境、子代理接入和只读沙盒假设与 DSH Go 原生插件不同，**不复用它的运行时**；只借鉴它的角色分工、简报/验收/返工思路。
- 原生插件只能声明胶囊、菜单、状态条、面板、设置项等原生表面；**不能直接把“Fusion · 自动”插进原生模型菜单**。用户已选择面板 + 胶囊，不要求模型菜单入口。
- 这台手机运行在没有可用沙盒的 Linux 环境里。旧 Fusion 靠只读沙盒限制 Lead 写文件的机制在这里不可用。本设计改为：**Router 只做纯模型调用，不注册任何工具**，因此不存在读写文件或执行命令的能力；只有 Worker 拥有宿主授予的工具。这是结构性限制，不靠提示词。
- DSH Go 的审批策略仍由宿主决定；插件不绕过审批，也不更改 Worker 会话的权限预设。
- 原生插件通过 `ctx.inject(['dshGo'], …)` 注册表面；引擎侧能力（`llm`、`sessionController`、`agents`）用服务查找并做可用性检查，缺失时在面板里明确显示，不让插件加载失败。
- 原生桥 `0.5.0` 提供 v2 视图（表单、动态选项等）、`settings.items`、`chat.panel` 等；本机 App `2.3.3` 实测支持这些表面。

## 方案比较

### A. 独立轻量实现（选中）

在新插件里实现 Router/Worker 编排：

- Router 直接用 `ctx.llm.stream()` 调用 Lead 模型，不经过会话，不带工具。
- Worker 用 `sessionController` 创建/恢复独立会话，用 `agent.model.select()` 选 Sidekick 模型，用 `agent.followup()` 派任务，`agent.whenIdle()` 后收集报告和工具证据。
- 任务状态写 JSON 文件，原生面板轮询/订阅显示。

优点：依赖少、行为可预测、在手机上能跑；Router 无工具，正好绕开无沙盒的限制；后续易改。缺点：Worker 的后台任务、子代理树、复杂恢复、缓存保活等不如旧 Fusion 完整；需要自己实现提示词、验收和恢复。

### B. 复用 `dsh-model-fusion` 引擎

把旧插件的 Lead/Sidekick 执行层和 SQLite 接进来，外面加 Router/事件层和原生面板。

优点：执行/验收/返工代码成熟。缺点：旧插件面向网页/桌面宿主和子代理接口，含大量 web client 和沙盒假设；接口不是为第三方编排公开的；在 DSH Go 上适配和升级风险高。

### C. 只做原生外壳

底层不动，只给旧 Fusion 做原生面板/设置/状态显示。

优点：最省事。缺点：满足不了“Super-agent 改进”的 Router/Worker、定时、持久任务和明确授权；也无法解决无沙盒下 Lead 的约束。

结论：选 A。B 的成熟逻辑只作为设计参考，不作为运行时依赖。

## 架构

### 1. 原生表面

插件包名 `local-superfusion`，显示名“超融 / SuperFusion”，图标 `robot`。

- **胶囊**：`composer.actions` 一个动作，id `delegate`，标签“超融”，需要 `draft`。
  - 有草稿：当作手动触发，创建任务并后台启动编排，然后打开面板。
  - 草稿为空：直接打开“超融”面板。
  - 不自动发送草稿，不自动清空输入框。
- **面板**：`panels` 一个面板，id `superfusion`，标题“超融”，`placement: ["chat.panel", "features"]`，`presentation: "page"`。包含“任务 / 定时 / 设置”三个页签。
- **设置入口**：`settings.items` 一个 `kind: "panel"` 项，id `open-panel`，组 `ai`，标签“超融”，副标题“模型与定时任务”，点开同一个面板。
- **v1 不常驻状态条、不加消息菜单**，避免手机界面变吵；任务状态都在面板里。

面板是 v2 视图：`tabs` + `form` + `select`/`textField`/`number` + `list` + `steps` + `actions` + `callout`。插件检查器不接受 `select` 的动态选项，因此模型选择用可点按的列表（点一行即设为 Lead 或 Sidekick），不在清单里写死；继续方式用固定的阶段选项，提交时由插件按当前阶段校验。

### 2. 领域模型（轻量版）

借鉴 Super-agent 的概念，但只保留手机单用户场景需要的部分：

| 概念 | 本插件的实现 |
|---|---|
| Trigger（触发） | 手动：胶囊打开时输入框草稿；面板表单。定时：到点的计划。每条记录 id、文本、来源、工作目录、时间。 |
| Eval（评估） | Router 对触发做一次纯模型调用。输出 `answer / accept / clarify / ignore`。 |
| Decision（决定） | 存在任务上：决定、理由、标题、简报、回答或问题。 |
| Mandate（授权） | 手动触发 = 用户显式点按。定时触发：计划必须 `enabled`；`mode=record` 只产生待批准任务，用户对这一次触发点“批准执行”后才创建 Worker；`mode=execute` 才允许自动创建 Worker。 |
| Ticket（工单） | 一个任务。包含原始需求、工作目录、简报、状态、尝试记录、Worker 会话 id、最终结果。 |
| Assignment（派工） | 一次 Worker 执行。记录开始/结束时间、会话、报告、工具证据、审查结果。返工复用同一个 Worker 会话。 |
| Report（报告） | Worker 最后一条助手消息；并收集本次执行期间最近的工具结果作为证据。 |
| Schedule（计划） | 用户创建的定时规则：名称、任务文本、间隔分钟、模式（仅记录/允许执行）、工作目录、是否启用、下次运行时间、最近结果。 |

任务状态：`queued`（排队）、`evaluating`（研判）、`needs_approval`（待批准）、`running`（执行）、`reviewing`（审查）、`needs_human`（等人）、`done`（完成）、`failed`（失败）、`stopped`（停止）、`interrupted`（中断）。

同一时刻只执行一个 Worker 任务，其余排队；`needs_human`、`needs_approval` 不占用执行位，不会堵住后面的任务。这样成本、手机资源、并发写文件都可控。

### 3. Router（Lead）

Router 是纯模型调用，不创建 Agent、不注册工具、不读写文件：

- 用 `ctx.llm.listProviders()` / `ctx.llm.listModels(provider)` 构建面板里的模型列表。
- 用 `ctx.llm.resolveCallConfig()` 校验用户选择的线路。
- 用 `ctx.llm.stream({ provider, model, system, messages, signal })` 读取文本块并拼接；不解析工具调用。
- 调用失败（额度、认证、网络、超时）不自动无限重试；记录错误，交给用户“重试”。
- Router 的完整提示词和原始输出（按长度截断）写入任务记录，作为插件自己的审计日志；请求/响应不绑定某个 DSH 会话。

**评估提示**要求模型只返回 JSON：

```json
{
  "decision": "answer | accept | clarify | ignore",
  "title": "任务标题",
  "brief": "给 Worker 的简报",
  "answer": "直接回答时使用",
  "question": "需要用户补充时使用",
  "reason": "忽略/拒绝的原因"
}
```

- `answer`：Lead 直接回答，不启动 Worker；结果只显示在任务详情里（可复制/放进输入框）。
- `accept`：手动触发或 `mode=execute` 定时触发，创建 Worker 任务；`mode=record` 定时触发则进入 `needs_approval`，由用户对这一次触发批准或忽略。`brief` 写明目标、约束、验收标准、工作目录，并提醒 Worker 最后交一份结构化汇报。
- `clarify`：标记 `needs_human`（阶段 `eval`），面板显示问题；用户补充后重新研判。
- `ignore`：不执行；记录原因。`record` 模式下的 `accept` 只会进入 `needs_approval`，不会直接创建 Worker。

**审查提示**要求模型只返回 JSON：

```json
{
  "decision": "accept | rework | needs_human",
  "summary": "给用户的最终说明（做了什么、验证了什么、还剩什么）",
  "feedback": "返工时给 Worker 的具体意见",
  "question": "需要人决定时的问题"
}
```

审查输入：原始需求、Router 简报、Worker 报告、最近工具证据（工具名、是否失败、输出片段）、当前返工次数。Lead 没有工具，不能自己跑测试；因此提示词明确要求“只能依据报告和证据判断，证据不足就返工或交给人，不得声称已完成未验证的检查”。

**解析失败**：
- 评估阶段：标记 `failed`，保存原始输出片段，用户可重试；不猜测决定。
- 审查阶段：标记 `needs_human`，把原始审查文本给用户，不自动 accept。

JSON 解析要容忍 markdown 代码围栏和前后废话，但最终必须得到合法对象和合法 decision；字段做长度上限和类型校验。

### 4. Worker（Sidekick）

- 首次执行：用 `sessionController.create({ sessionId, cwd })` 创建独立会话（会话 id 以 `superfusion-` 开头，标题“超融：<标题>”），再用 `sessionController.resolveAgent()` 取到 Agent。
- 用 `agent.model.select({ provider, model })` 把 Worker 线路设为面板里选的 Sidekick；不修改全局默认模型。
- 用 `agent.followup({ content: [{ type: 'text', text: brief }], source: { kind: 'user' } })` 派任务，`await agent.whenIdle()`。
- `whenIdle()` 后从 `agent.session.snapshotEvents()` 取本次派工后的最后一条 `assistant/message` 作为报告；遍历 `tool/call` 和 `tool/result`，把最近的工具结果（最多 12 条、每条截断）作为审查证据。
- 返工：复用同一个 Worker 会话，把审查意见作为后续消息发进去；Worker 继续在原上下文里改。最多返工次数默认 2，可在设置里改（建议上限 3）。
- 会话保留：Worker 会话留在用户的会话列表里供查看，插件不自动删除或归档。任务被裁剪、或用户自己删了会话后，“继续/重试”会创建一个新的 Worker 会话，并把已有简报和结果作为背景交进去。
- 中断/重启后：Worker 会话可能还在磁盘上。任务标记为 `interrupted`，面板给“继续”按钮；用户点按后恢复会话或重跑。不会在后台自动恢复，避免重启后自动花费 Token。
- 超时：每次 Worker 轮次有上限（默认 20 分钟）。超时后取消当前轮次并标记 `needs_human`，保留会话供继续；等待宿主审批的时间不计入超时。v1 不追踪 Worker 启动的后台任务；简报要求 Worker 在本轮内完成验证、不要留下后台作业（这是已知限制，后续可改为接入 `jobs`/`subagents` 等待）。
- 审批等待：监听 Worker 会话的 `approval/asked` / `approval/decided` 事件；有 `asked` 尚未配对 `decided` 时，任务详情显示“等待你在 App 里批准”，超时计时暂停。审批被拒绝或宿主策略为 `never` 时，Worker 自己会收到失败结果并汇报；插件不代替审批，也不改策略。
- 工作目录：手动触发优先用胶囊/面板 context 的 `cwd`；面板表单可填写；定时计划保存时记录工作目录。目录必须存在且可写，否则任务失败并显示原因。插件自己只写状态文件，不替 Worker 写用户文件。
- 权限：不修改会话的权限预设，Worker 是否弹审批、能否执行命令由 DSH Go 宿主决定；插件只负责派任务和收集结果。

### 5. 人机回环

任务进入 `needs_human` 时，详情里有一个“补充/意见”输入框；按钮随阶段变化：

- **阶段 `eval`（Lead 追问/研判拿不准）**：按钮“提交补充并重新研判”。插件把用户补充接在原需求后面，重置到 `evaluating`，再调一次 Router。
- **阶段 `review`（审查拿不准/输出格式不对）**：按钮“再让 Lead 审一次”和“接受当前结果”。“再让 Lead 审一次”把用户补充作为审查背景重新审查；“接受当前结果”把任务标记为 `done`、`outcome: "user_accepted"`，详情和结果里明确写“用户接受，未完成自动验证”，并提供复制/放进输入框。
- **阶段 `worker`（Worker 超时/中断/失败）**：按钮“继续”（用同一会话接着做；会话不存在则重建并附上已有简报）和“停止”。继续时给 Worker 发一条“从当前状态继续完成原任务”的消息；不会重置已有改动。
- **返工到上限**：自动转为 `needs_human`，阶段 `review`，显示最后一次审查意见。用户可“补充意见再返工一次”（需明确点按，记为 `user_overrides`，不受 maxRework 限制）、“接受当前结果”或“停止”。
- **`failed`**：按失败阶段给“重试研判”或“重试执行”；不自动循环重试。
- **`needs_approval`**：显示 Router 的简报、理由和授权来源（哪个计划、哪次到点）；按钮“批准执行”与“忽略”。批准后为同一次触发启动 Worker；忽略后 `done`、`outcome: "ignored"`。

“继续/重试/批准”都只由用户在面板点按触发；`done` 的结果说明必须区分“Lead 审查通过”“用户接受”“Lead 直接回答”“已忽略”，不把用户接受说成自动验证通过。

### 6. 定时与授权

- 计划字段：`name`、`prompt`、`intervalMinutes`（建议最小 5，最大 10080）、`mode`（`record` / `execute`）、`workspace`、`enabled`、`nextRunAt`、`lastRunAt`、`lastTaskId`。
- 新计划默认 `mode: "record"`、`enabled: true`；面板上用明确的开关/选择让用户改成“允许执行”，并显示警告“Worker 会在工作目录读写文件、运行命令”。
- 引擎内 `setInterval` 每 30 秒检查一次到点计划；引擎未运行时不会触发，重新启动后对过期计划只补跑一次，然后按间隔推进 `nextRunAt`，不会补出一串历史任务。
- 计划执行：
  - `record`：只创建任务、让 Router 研判并记录决定；Router 判 `accept` 时进入 `needs_approval`，不创建 Worker，等用户对这一次触发批准。
  - `execute`：Router 同意后才创建 Worker。
- 排队与积压：
  - 同一计划已有未结束任务（排队、执行、待批准、等人、中断）时，新的到点触发合并跳过，不重复排；
  - 排队上限 5 条（手动与定时合计）；满了就跳过并记录原因；手动任务的排队优先于定时任务；
  - 引擎重启时，`evaluating`/`running`/`reviewing`/`reworking` 的任务转 `interrupted`，不自动续跑；手动 `queued` 任务保留并继续排队；重启前的定时 `queued` 任务丢弃并记录“重启不补跑”，避免堆积花费；
  - `needs_human`、`needs_approval` 不占执行位，释放执行位给下一条排队任务。
- 全局“暂停全部定时任务”按钮；暂停/恢复是针对定时触发，不影响用户手动任务。
- 定时任务受 Router 审查和用户明确授权双重约束；`execute` 是用户显式打开的模式，不是模型自行推断。

### 7. 持久化

- 状态文件：`$DSH_HOME/plugins/local-superfusion/state.json`；`DSH_HOME` 未设置时用 `~/.dsh`。目录不存在则创建，文件权限 `0600`。
- 原子写：先写临时文件再 rename；所有写入串行化，避免面板/定时器/任务同时改状态导致覆盖。
- 内容：`version`、`settings`、`tasks`、`schedules`、`ui`、`events`。
- 裁剪：最多保留最近 30 个任务、100 条事件；长文本在状态里保留完整结果，面板下发时截断。任务报告和最终结果不自动外发。裁剪任务状态不会删除对应的 Worker 会话；Worker 会话由用户自己在会话列表里管理。
- 读取失败：把坏文件改名为 `state.json.bad-<时间戳>`，从空状态开始，并在面板显示“状态文件损坏，已保留备份”。
- 卸载插件不会自动删除状态文件；README 写明位置和手动清理方式。
- 设置只存 provider/model id 和开关，不存 API Key 或令牌。
- Router 的提示词/原始输出按任务保留（截断后），与任务报告、审查意见一起作为审计记录。

### 8. 原生面板信息结构

**任务页签**

1. 顶部状态行：模型是否配置、定时任务是否暂停、运行中/排队/待处理数量。未配置时给 callout 和跳转设置入口的提示。
2. “需要你处理”：`needs_approval`、`needs_human`、`failed`、`interrupted` 的任务，放在最前面；每条可点开详情。`needs_approval` 排在最前，因为只需点一下“批准执行 / 忽略”。
3. “进行中”：`queued`、`evaluating`、`running`、`reviewing`。
4. “最近”：最多 5 条 `done`/`stopped`。
5. 任务详情（选中后显示）：标题、状态、来源、工作目录、Lead/Sidekick 模型、`steps`（研判/执行/审查）、简报、Worker 报告、审查意见、最终结果、错误/问题、是否在等审批、Worker 会话 id（可复制）。
6. 任务操作（按状态变化）：批准执行、忽略、补充并重新研判、再让 Lead 审一次、接受当前结果、补充意见再返工一次、继续、重试、停止、复制结果、结果放进输入框、返回列表。`insert` 只放输入框，不发送。人机回环的按钮和输入框只在对应阶段出现（或由数据驱动为不可用）。
7. 新任务表单：任务文本、工作目录（默认当前上下文目录）、开始。表单提交后清空任务文本。

**定时页签**

1. 全局暂停/恢复按钮；当前状态。
2. 计划列表：名称、模式（仅记录/允许执行）、下次运行、最近结果；点开详情。
3. 计划详情：文本、间隔、工作目录、下次/上次运行、操作（启用/暂停、立即运行、删除）。删除用两步确认（第一次点“删除”后按钮变成“确认删除”，第二次才删）。
4. 新建计划表单：名称、任务、间隔分钟、模式、工作目录、保存。

**设置页签**

1. Lead / Sidekick 模型列表：显示当前线路；点一行即设为该角色。返工次数用数字表单保存。
2. 返工次数（数字，1–3，默认 2）。
3. 说明：Lead 只做文字研判；Worker 会在工作目录读写文件并运行命令；定时任务默认只记录，允许执行后才会自动动手。
4. 数据文件位置和说明；v1 不提供删除 Worker 会话或清空历史的按钮，避免误删用户可见数据。

所有文案短、中文全角标点；报错像人话，例如“这台引擎没有可用的模型线路”“目录不存在：/xxx”“Lead 返回的格式看不懂，已保留原文”。

### 9. 模块划分

- `lib/index.js`：插件入口；注册 `dshGo` 表面；启动调度器；处理作用域。
- `lib/store.js`：默认状态、加载/保存、原子写、迁移、裁剪。
- `lib/llm.js`：模型列表、路由编码/解析、`ctx.llm.stream()` 文本收集、JSON 提取。
- `lib/prompts.js`：Router 评估/审查提示词（中文为主）。
- `lib/sessions.js`：Worker 会话创建/恢复、模型选择、派工、读取报告和工具证据、取消、审批等待检测。
- `lib/orchestrator.js`：任务状态机、队列、Router→Worker→Review→Rework、重试/继续/停止。
- `lib/scheduler.js`：到期计算、tick、补跑一次。
- `lib/view.js`：面板 v2 视图和给 App 的快照数据。
- `lib/util.js`：截断、时间、标题、文本提取等纯函数。
- `test/`：Node 自带测试运行器，覆盖纯逻辑；需要引擎的集成路径用真实宿主手工/脚本验证。
- `README.md`：安装、使用、数据位置、限制；`cordis.patch.yml`；`package.json`。

### 10. 安全与明确授权

- 手动任务：用户点胶囊/提交表单是明确动作；胶囊不自动发送草稿。
- 定时任务：默认 `record`；`execute` 需要用户明确选择并显示警告；全局可暂停。
- Router 无工具；Worker 的工具和审批按宿主策略。插件不提升权限、不改权限预设、不绕过审批。
- 插件不读取剪贴板，不读取消息正文；只读输入框草稿（用户点胶囊时）和任务表单内容。
- 状态文件不含密钥；面板不显示 API Key。
- 所有 `insert` 只填入输入框；所有 `copy` 只在用户点按时执行；`open` 只打开本插件面板或白名单页面。
- 不自动删除用户文件；删除计划只删插件自己的记录。

## 非目标与反目标

非目标：

- 不提供网页/桌面 UI，不注册模型菜单项，不做 GitHub/飞书来源，不做多 Worker 并行，不做跨设备同步。
- 不做成本估算、额度管理、缓存保活、多用户策略。
- 不做 Router 的文件读取工具或沙盒；v1 的审查依据只有 Worker 报告和工具证据。

反目标：

- 不能在缺少用户明确授权时自动启动 Worker；授权只来自手动点按、计划显式打开“允许执行”，或 `needs_approval` 上的一次“批准执行”。
- 不能把模型没验证过的内容说成已验证。
- 不能在无人点按时自动发送消息、修改用户输入框或弹出打扰性的常驻条。
- 不能依赖旧 `dsh-model-fusion` 的运行时才能工作。

## 验证方式

1. `node $DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs <插件目录> --load --lang zh --app 2.3.3 --budget panel`，确认清单、处理函数、视图和预算通过。
2. `node --test` 跑纯逻辑测试：状态加载/保存/裁剪、模型路由编码、JSON 提取、提示词关键约束、到期计算、排队/合并/上限、重启规则、报告/工具证据提取、`needs_human` 各阶段继续、`needs_approval` 批准/忽略、审批等待检测、状态机转换（注入假依赖）。
3. `dsh plugin --profile web add <插件目录>` 安装；检查宿主日志/插件列表。
4. 在本机 DSH Go 里实际打开面板：模型列表有本机线路；点选 Lead/Sidekick；用免费/便宜线路提交一个最小手动任务，确认会话创建、报告收集、审查、面板状态；提交一个 `record` 计划，确认 Router 接受后只进入 `needs_approval`、不创建 Worker，再点“批准执行”验证能启动一次；`execute` 模式用“立即运行”按钮验证一次。
5. 检查状态文件权限为 0600、无密钥、重启引擎后任务显示为可继续/已中断/待批准；检查 Worker 会话仍在会话列表里。
6. 把插件目录（去掉开发临时文件）打成 zip，放到 `/sdcard/Download/DSH-Go/`，写一份安装说明。

## 留给实现者的决定

- 具体提示词措辞、JSON 字段长度和截断值。
- 用 `sessionController.create` 还是 `agents.create` 作为 Worker 入口；以本机公开 API 实测为准，优先 `sessionController`。
- 表单提交值在 App 里的准确形状（是否包在 `data`/`values` 里）；实现时兼容常见形状并用真实 App 验证。
- Worker 后台作业的等待策略（v1 先按限制处理，不承诺完整追踪）。
- 状态文件读取失败时是否显示警告；面板细节布局。
- 是否在后续版本加入状态条、消息菜单、更多来源或 Router 只读工具。
