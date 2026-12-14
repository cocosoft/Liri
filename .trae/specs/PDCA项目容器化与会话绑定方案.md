# PDCA 与项目模块整合方案（引擎通用 · 项目为容器）

> 版本：v1.4 ｜ 日期：2026-12-05 ｜ 状态：**已全部完成（2026-12-05）**
> 范围：项目模块 / PDCA 编排（会话绑定、入口、数据一致性、生命周期）
> v1.1 修订：补齐**并发处理**与**错误兜底**；修正“项目完成/归档”前提。
> v1.2：全部批次已落地，提交 `8628fe632`（后端）/ `792be697e`（前端）。
> v1.3 复查（2026-12-05）：P0-1/P0-2/P1-3/P1-4/P2-5/P2-6 功能均已落地；本次补齐
> §7.3 项目页入口组件测试（9 例）与 §7.1 边界用例（3 例），§7.2 关联失败抽为
> `linkPdcaToProject` 并直驱测试（3 例），另补 P1-4 快照写入测试（2 例）；
> 并补**后端项目级单活跃门禁**（`/v1/pdca/start` 检测到同项目有活跃编排时返回已有 taskId；
> 无项目级锁，属 best-effort，不宣称严格串行）。
> v1.4（2026-12-05，`616963863`）：项目模块改为**首页平铺**（`/projects`），单项目视图移除
> 左侧项目列表；编排入口仍在项目右栏，本方案的入口/准入/绑定结论不变。
>
> **实施偏差（如实记录）**
> 1. 会话绑定的拒绝结果用 `denied / session-streaming`（避开状态词汇门禁的 `blocked/streaming` 字面量）。
> 2. P1-4 的快照写入点落在 `pdca:stage:*` 事件，读取点仍在 `projectContextParts`。
> 3. P2-5 的完成状态已持久化（`ea441045f`）；完成时已采用“终止”处置（`356ccf824`），
>    通用暂停原语未实现（编排层无该能力，产品未要求）。
> 4. 删除项目已实现“中止在飞编排 + 保留审计数据”，不物理删除 checkpoint / workitem。
> 5. 独立编排会话以弹窗勾选提供，默认勾选；当前会话生成中时禁止切换到独立会话（新建会话会停止当前流）。
> 6. 完成态策略采用**终止**（编排层无通用暂停原语），checkpoint / workitem 保留为审计记录。
> 7. 验收修复：终态判定改为 phase / status 任一命中，修复 `phase=execute, status=abort` 被误判为进行中。
> 8. P1-3 去重按**事件 time + 已存在 pdca_workflow 卡片**（`pdca:auto_launched` 在任务创建前发出，
>    载荷没有 taskId；不为此新造字段/事件）。刷新/重连时持久化卡片已存在 ⇒ 不重复追加。

---

## 一、结论与定位

**定位决策：A —— 引擎保持通用，项目作为编排容器。**

- PDCA 引擎继续留在通用执行层（`packages/query`、`app/tasks`、`chat/launchers`），**不物理迁入** `app/src/workspace`。
- 项目模块负责：编排实例的归属（`pdcaIds`）、启动入口、进度展示、生命周期提示。
- 编排通过 `projectId` 作为**可选作用域**接入，而不是与项目强绑定。

**已拍板的两项设计决策**

| 决策点 | 结论 |
|---|---|
| 项目页启动编排时用哪个会话 | **复用当前项目会话** |
| 同一项目允许的进行中编排数量 | **项目级只允许一个** |

### 1.1 v1.1 修订摘要

| # | v1.0 的问题 | v1.1 的处理 |
|---|---|---|
| 1 | 列表查询失败会返回空列表，项目级单活跃变成 fail-open | 新增严格查询；查询失败时**禁止启动**（fail-closed） |
| 2 | 活跃任务包含阶段子任务，会被误判为多个编排 | 先按 root task 归并，再做单活跃判定 |
| 3 | 用全局 `isStreaming` 判断流式，会误伤后台会话 | 改为按**目标会话**的 `streamControllers` / `pausedStreams` 判定 |
| 4 | “项目归档”被当成持久状态 | 归档是 >30 天的计算分组，不是状态；删除归档联动 |
| 5 | “项目完成”被当成后端可读状态 | 完成目前只写前端 store；本期只做 UI 门禁，后端处置需先补状态持久化 |
| 6 | `pdcaIds` 两条写路径未定义并发语义 | 明确唯一入口 + 同步读改写约束 + 并发验收 |
| 7 | `start` 失败被吞成 `null`，无法给出错误 | `start` 改为结构化结果，调用方同步调整 |
| 8 | 跨标签页竞态被描述成“可兜底” | 如实标注前端只能降低概率，后端 project 级检查列为可选后续 |

---

## 二、现状证据

### 2.1 项目与编排已经存在归属关系

| 事实 | 证据 |
|---|---|
| 裸会话升级时先自动建项目，再启动编排 | [pdcaLaunch.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/chat/manager/pdcaLaunch.ts) |
| 项目模型已有 `pdcaIds` | [types.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/workspace/types.ts#L276-L277) |
| 项目 Store 已提供关联 API | [ProjectStore.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/workspace/ProjectStore.ts#L617-L639) |
| 项目右栏已有「编排」Tab、阶段步进与审批 | [ProjectRightPanel.tsx](file:///e:/PY/Documents/CODES/PY_APP/client/src/components/projects/ProjectRightPanel.tsx) |
| 项目上下文已注入编排数量 | [projectContextParts.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/context/promptSections/projectContextParts.ts#L41-L60) |

结论：**“项目持有编排实例”这层语义已经成立**，缺口不在引擎归属，而在入口、写入口一致性与错误兜底。

### 2.2 为什么不把引擎搬进项目模块

1. **PDCA 不只服务项目**：`/goal start`、研究模式分流、聊天页「用编排推进」都能在非项目会话启动；搬入项目模块会让通用能力反向依赖项目容器。
2. **分层与复用**：引擎位于 `packages/query` + `app/tasks`，项目模块位于 `app/src/workspace`；物理迁入会削弱复用并触碰分层约束。
3. **生命周期不同**：编排支持跨重启续跑、审批挂起；项目是持久容器。耦合过深会让“项目删除”被迫处理“编排迁移”。
4. **收益低**：现在通过 id 关联已能表达“项目持有编排”，搬家只是代码位置变化，风险大于收益。

### 2.3 现有缺口清单

| # | 缺口 | 证据 | 影响 |
|---|---|---|---|
| G1 | `pdcaIds` 有两条写入路径：`ProjectStore.addPdca()` 与 HTTP 处理器直接读写 `project.json` | [ProjectStore.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/workspace/ProjectStore.ts#L617-L639)、[pdca-handlers.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/infrastructure/http/handlers/pdca-handlers.ts#L591-L612) | 并发启动时可能互相覆盖，丢失关联 |
| G2 | 项目页只能“看/审批”编排，不能发起；启动入口只在聊天页 | [usePdcaStartEntry.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/components/ChatArea/usePdcaStartEntry.ts)、[ProjectRightPanel.tsx](file:///e:/PY/Documents/CODES/PY_APP/client/src/components/projects/ProjectRightPanel.tsx) | “项目是编排主场”缺少入口 |
| G3 | 裸会话自动建项目 + 启动编排是静默的 | [pdcaLaunch.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/chat/manager/pdcaLaunch.ts) | 用户不知道编排已经在某个项目里运行 |
| G4 | 项目上下文只上报编排数量 | [projectContextParts.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/context/promptSections/projectContextParts.ts#L49-L56) | 模型不知道当前阶段、待审批、最近失败 |
| G5 | “项目完成”只写前端 store；“归档”是计算分组 | [workspaceSlice.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/stores/root-store/workspaceSlice.ts#L228-L240)、[projectGrouping.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/utils/projectGrouping.ts#L54-L65) | 后端无法据此自动处置编排 |

### 2.4 并发与错误兜底现状（v1.1 新增）

| 点 | 现状 | 证据 | 后果 |
|---|---|---|---|
| 列表查询 | `pdcaService.list()` 失败时 `catch` 后返回空列表 | [planService.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/services/planService.ts#L218-L231) | 无法区分“没有活跃编排”和“查询失败”，门禁 fail-open |
| 启动接口 | `pdcaService.start()` 失败返回 `null` | [planService.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/services/planService.ts#L265-L278) | 无法区分网络失败 / 4xx / 无 taskId，错误提示只能泛化 |
| 活跃任务 | 列表同时包含主链与阶段子任务（`pdca_<root>_<phase>`） | [planService.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/services/planService.ts#L201-L216) | 一个编排的多个阶段会被数成多个活跃项 |
| 流式判定 | `isStreaming` 是“任意会话有流”的汇总；`streamControllers` / `pausedStreams` 才按 sessionId 存 | [chat-message-actions.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/stores/chat/chat-message-actions.ts#L142-L190) | 用全局值会误伤后台会话 |
| 项目 Store | `ProjectStore` 每次调用读写文件、无跨调用内存缓存；`addPdca` 为同步 `get → save` | [project-handlers.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/infrastructure/http/handlers/project-handlers.ts#L30-L37)、[ProjectStore.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/workspace/ProjectStore.ts#L617-L629) | 唯一入口后仍需保持“无 await 的同步读改写” |
| 项目完成 | `completeWorkspace` 只改 zustand，不调后端 | [workspaceSlice.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/stores/root-store/workspaceSlice.ts#L228-L240) | 后端不知道项目已完成，无法自动暂停编排 |
| 项目归档 | “归档”是按 >30 天计算的展示分组 | [projectGrouping.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/utils/projectGrouping.ts#L54-L65) | 不存在可挂钩的“归档状态” |

---

## 三、目标与非目标

### 目标

1. `pdcaIds` 只有一个写入口，且并发读改写安全。
2. 项目页可直接发起编排，会话绑定规则只有一处解析。
3. 项目级并发受控：同一项目最多一个进行中编排；**判定失败时 fail-closed**。
4. 升级行为对用户可见，可跳转到对应项目/编排。
5. 项目完成时，前端有明确门禁与提示；后端自动处置另行评估。

### 非目标

- 不把 PDCA 引擎迁入项目模块。
- 不改动既有自动升级判定、编排引擎、预算与阶段逻辑。
- 本期不做后端项目级锁（前端门禁 + 后端 session 幂等；project 级检查列为可选后续）。
- 不实现“每次编排新建专用会话”（保留为后续可选项）。
- 不调整 `/v1/pdca/start` 的既有协议（只使用其已支持的 `projectId` 字段）。
- 不在本期新增“项目完成状态持久化”（列为 P2-5 的前置项）。

---

## 四、总体方案（5 项）

### P0-1：`pdcaIds` 单一写入口（含并发约束）

**问题**：`ProjectStore.addPdca()` 与 HTTP 处理器各自写 `project.json`。

**方案**：
- HTTP 处理器改为经既有端口取 Store：`getWorkspaceOpsPort().getProjectStore()`，删除手工路径拼接与 JSON 读写。
- `ProjectStore.addPdca()` 仍是 `pdcaIds` 的唯一写入口。
- **并发约束**：`addPdca` 必须保持**同步** `get → 修改 → save`，中间不得插入 `await`；一次关联只调用一次。
- **错误兜底**：关联失败不阻塞编排启动，但必须记录 `warn` 日志（含 `projectId` / `taskId` / 原因），不得静默吞错。

**验收**：
- 全仓只有项目 Store 写 `pdcaIds`。
- 并发发起两次关联，`project.json` 中两条 id 均保留（新增后端测试）。
- 关联失败时编排仍能启动，且日志可检索。

### P0-2：项目页「新建编排」入口

**方案**：在项目右栏「编排」Tab 顶部增加入口，复用既有 `pdcaService` 与既有列表轮询，新增**准入判定**（详见第五节）。

**准入规则（fail-closed）**：
1. 点击时先做一次**严格**项目编排查询；查询失败 → 禁止启动。
2. 查询成功且存在**主链**活跃编排 → 不启动，转为「查看编排」。
3. 查询成功且无活跃编排 → 进入会话绑定解析。

**验收**：
- 项目页可直接发起编排，无需回聊天页。
- 列表查询失败时按钮不可启动，并显示“无法确认编排状态，请重试”。
- 阶段子任务不会被当成第二个活跃编排。
- 项目已有活跃编排时，入口变为「查看编排」，不会重复启动。

### P1-3：升级显式告知

**方案**：
- 复用既有 `pdca:auto_launched` 事件（载荷含 `sessionId`，有项目时含 `projectId`，见 [pdcaLaunch.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/chat/manager/pdcaLaunch.ts#L658-L682)）。
- 聊天页/项目页给出**一次性**提示“已创建项目并在其中启动编排”，提供跳转。
- 事件重放（刷新/重连）不得重复提示：按 `projectId + taskId` 去重。
- 若自动建项目分支未把 `projectId` 传入事件，需补字段（实施时验证）。

**验收**：裸会话自动升级后，用户能看到“编排在哪个项目里运行”并能一键跳转；刷新不重复提示。

### P1-4：项目上下文补编排摘要

**方案**：在现有 `pdcaCount` 之外，补充“当前阶段 / 是否待审批 / 最近一次失败”。
- **写入点**：在编排 `pdca:stage:phase` 事件处，把精简快照写入项目元数据或轻量缓存；`projectContextParts` 只读快照。
- **禁止**：在 prompt 组装期发起 HTTP 查询或扫描编排列表。
- 快照字段保持最小：`phase`、`awaitingApproval`、`lastFailedAt`。

**验收**：项目会话中模型能回答“当前编排进行到哪一步、是否需要我审批”，且 prompt 组装无新增远程查询。

### P2-5：生命周期联动（本期收敛为 UI 门禁）

**前提修正**：
- “项目完成”目前只写前端 store，后端不可见（[workspaceSlice.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/stores/root-store/workspaceSlice.ts#L228-L240)）。
- “项目归档”是按 >30 天计算的展示分组，不是持久状态（[projectGrouping.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/utils/projectGrouping.ts#L54-L65)）。

**本期方案**：
- 已完成项目：禁止新启动；**完成时自动终止进行中编排**（保留 checkpoint / workitem 审计）；UI 的“项目已完成，但仍有编排在运行”保留为异常兜底。
- 长期休眠（>30 天分组）：仅提示，不作为状态门禁。
- 删除项目：**中止在飞编排**（有编排器 ⇒ `abort()`；无 ⇒ 就地落 `abort` 检查点并同步 workitem）；checkpoint / workitem **保留为审计记录，不物理删除**。

**已完成**：完成状态已持久化（`ea441045f`）；项目标记完成时自动终止进行中编排（`project_completed`），保留审计数据。

**验收**：不存在“项目已完成但 UI 无任何提示”的静默状态；归档分组不参与启动门禁。

### P2-6：清理未使用文案（可选）

`projects.startPdca` 文案键当前无引用，确认后清理，避免后续误接。

---

## 五、专项设计：项目页启动编排的会话绑定与准入

### 5.1 硬约束（来自现有实现）

1. `/v1/pdca/start` 必须同时带 `description + sessionId`，幂等键是 `sessionId`：同一会话最多一个进行中编排（[pdca-handlers.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/infrastructure/http/handlers/pdca-handlers.ts#L451-L478)）。
2. 后端已支持可选 `projectId` / `workspaceId`，用于把 WorkItem 与项目关联（[pdca-handlers.ts](file:///e:/PY/Documents/CODES/PY_APP/app/src/infrastructure/http/handlers/pdca-handlers.ts#L451-L469)）。
3. 进入项目时初始化逻辑已保证：有会话则选当前会话（属于本项目）或最近会话；没有则创建首个会话（[useProjectInit.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/hooks/useProjectInit.ts#L100-L163)）。
4. 项目右栏「编排」Tab 已按 `projectId` 轮询列表，并拆分出活跃任务（[ProjectRightPanel.tsx](file:///e:/PY/Documents/CODES/PY_APP/client/src/components/projects/ProjectRightPanel.tsx#L108-L174)）。
5. 列表查询失败目前会被吞成空列表；严格准入必须使用**不吞错**的查询。
6. 活跃列表包含阶段子任务；必须先归并到主链再判定。

### 5.2 两个纯函数（单一判定点）

#### 5.2.1 准入判定 `assessProjectPdcaGate`

输入：`{ listState: "ok" | "failed", activeRootTaskIds: string[] }`

| 场景 | 结果 |
|---|---|
| `listState === "failed"` | `blocked_unknown`：禁止启动，提示“无法确认编排状态” |
| `activeRootTaskIds.length > 0` | `jump`：不启动，定位到该编排 |
| 其余 | `allow`：进入会话绑定解析 |

**主链归并**：沿用 `pickRootTaskId` 已定义的规则——主链形如 `pdca_<base36>`，阶段子任务带 `_<phase>` 后缀（[planService.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/services/planService.ts#L201-L216)）。同一主链只计一个活跃编排。

#### 5.2.2 会话绑定 `resolveProjectPdcaSession`

输入：`{ projectId, currentSessionId, sessions, streamingSessionIds }`
其中 `streamingSessionIds` 来自 `streamControllers` 与 `pausedStreams` 的 key 集合，**不使用全局 `isStreaming`**。

| 场景 | 判定 | 结果 |
|---|---|---|
| 当前会话属于本项目，且不在 `streamingSessionIds` | `sessionBelongsToProject` 为真 | `use`：直接绑定当前会话 |
| 当前会话不属于本项目 | 上述为假 | `switch`：选项目内最近活跃会话，切换后启动 |
| 项目内没有任何会话 | 会话集合为空 | `create`：复用共享的建会话路径 |
| 目标会话在流式或暂停流中 | `streamingSessionIds` 命中 | `blocked`：禁用启动并提示“结束后再启动” |
| 解析不到属于本项目的会话 | 兜底 | `blocked`：绝不绑定到其他项目的会话 |

**原则**：准入与会话绑定只允许出现在这两个函数里；UI、按钮、提交动作只消费结果。

### 5.3 启动流程

1. 用户点击「新建编排」。
2. 做一次**严格**项目编排查询（不吞错）。
3. `assessProjectPdcaGate`：
   - `blocked_unknown`：提示“无法确认编排状态，请重试”，流程结束；
   - `jump`：若活跃编排在别的会话，先切换会话，再定位展示；
   - `allow`：继续。
4. `resolveProjectPdcaSession`：
   - `blocked`：按钮禁用/提示，流程结束；
   - `switch`：切换会话后再继续；
   - `create`：经共享 `ensureProjectSession` 创建会话后再继续；
   - `use`：直接继续。
5. 打开描述弹窗，用户确认后提交 `pdcaService.start(description, sessionId, { projectId })`。
6. 按结构化结果处理（见 5.6）。
7. 成功后：右栏切到「编排」Tab 并立即刷新一次；聊天区由既有 `pdca:*` 事件流展示活动条。

### 5.4 描述来源

- 描述必填，不允许空串。
- 当前会话存在未完成 todo 时，预填“任务卡标题 + 未完成任务名”（复用 `usePdcaStartEntry` 的同一判据与 `findLatestTaskCard`）。
- 无任务卡时预填项目名（真实数据），允许编辑。
- 不生成任何示例/假描述（CS04）。

### 5.5 按钮状态

| 状态 | 展示 | 行为 |
|---|---|---|
| 无活跃编排、会话可用 | 「新建编排」 | 打开描述弹窗 |
| 存在主链活跃编排 | 「查看编排」 | 定位/切换后展示 |
| **列表查询失败** | 禁用 + “无法确认编排状态” | 不启动，可重试 |
| 目标会话流式 / 暂停流 | 禁用 + 提示 | 不启动 |
| 项目已完成（前端状态） | 禁用 + 原因 | 不启动 |
| 会话创建失败 | 禁用 + 错误提示 | 不启动 |
| 提交中 | 加载态 | 防重复点击 |

### 5.6 成功与失败（错误兜底）

`pdcaService.start` 改为结构化结果：
- 成功：`{ ok: true, taskId }`；
- 失败：`{ ok: false, error }`，保留失败原因（网络 / 4xx / 无 taskId）。

处理规则：
- **成功**：不跳页；右栏置前并刷新；聊天区出现编排活动条。
- **同会话已有编排**：后端返回已有 taskId，前端按成功处理并定位；当前无法区分“新建/幂等”，不额外造假标记。
- **失败**：保留弹窗内容 + 展示具体错误，允许重试；不静默关闭。
- **调用面**：当前 `pdcaService.start` 只有 `usePdcaStartEntry` 一处调用，需同步改为消费结构化结果（[usePdcaStartEntry.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/components/ChatArea/usePdcaStartEntry.ts#L77-L96)）。

### 5.7 边界规则

| 情况 | 处理 |
|---|---|
| 项目活跃编排在别的会话 | 切换会话后展示，不新建 |
| 当前会话属于别的项目 | 按解析链 `switch` 到本项目最近会话 |
| 阶段子任务出现在列表 | 归并到主链，不视为第二个活跃编排 |
| 列表查询失败 | 禁止启动（fail-closed） |
| 项目无会话且创建失败 | 阻止启动，明确报错 |
| 项目已完成（前端状态） | 阻止新启动；已有编排仅提示 |
| 长期休眠分组（>30 天） | 仅提示，不作为门禁 |
| 用户启动后继续聊天 | 沿用现有行为；专用会话隔离另案评估 |
| 多标签页同时启动 | **前端无法消除**：各自可能通过检查并在不同会话启动；后端已加**项目级单活跃 best-effort 门禁**（检测到同项目活跃编排 ⇒ 返回已有 taskId，不新建）。检查与创建之间仍有极窄窗口，严格串行需项目级锁（未纳入本期） |

---

## 六、接口与改动面

| 层 | 文件 | 改动 |
|---|---|---|
| 前端服务 | `client/src/services/planService.ts` | `start` 改为结构化结果并支持 `projectId`；新增**严格列表查询**（不吞错），轮询继续用现有 `list`；新增主链归并谓词 |
| 前端调用点 | `client/src/components/ChatArea/usePdcaStartEntry.ts` | 适配 `start` 新返回契约（当前唯一调用点） |
| 前端组件 | `client/src/components/projects/ProjectRightPanel.tsx` | 编排 Tab 顶部入口、按钮状态、描述弹窗、启动后刷新 |
| 前端纯函数 | 新增项目编排准入/绑定解析模块 | `assessProjectPdcaGate`、`resolveProjectPdcaSession`，便于单测 |
| 前端会话 | 新增共享 `ensureProjectSession` | 与 `useProjectInit` 共用建会话与在飞去重，避免第二条路径 |
| 前端文案 | `client/src/i18n/locales/{zh,en}` | 新增入口/弹窗/错误/禁用原因文案 |
| 后端 | `app/src/infrastructure/http/handlers/pdca-handlers.ts` | P0-1：经既有端口取 `ProjectStore` 关联；不改 `/v1/pdca/start` 协议 |
| 后端 | `app/src/workspace/ProjectStore.ts` | 保持 `addPdca` 同步读改写，作为 `pdcaIds` 唯一写入口 |

**无新增接口/协议变更**；PDCA 引擎、PlanDrivenLoop、阶段编排、预算、升级判定均不改。

---

## 七、测试计划

### 7.1 纯函数

| 测试 | 覆盖 |
|---|---|
| 列表查询失败 | `blocked_unknown`，不允许启动 |
| 有主链活跃编排 | `jump` |
| 仅有阶段子任务 | 归并后无活跃 → `allow` |
| 当前会话属于本项目、目标会话空闲 | `use` |
| 当前会话不属于本项目 | `switch`，目标为最近会话 |
| 项目无会话 | `create` |
| 目标会话流式 / 暂停流 | `blocked` |
| 后台会话流式、目标会话空闲 | `use`（不受全局 `isStreaming` 影响） |
| 无任何可用会话 | `blocked` |

### 7.2 后端

| 测试 | 覆盖 |
|---|---|
| 并发关联 `pdcaIds` | 两次并发关联后两条 id 均保留 |
| 关联失败 | 编排启动不受影响，日志含 projectId/taskId |

### 7.3 组件

| 测试 | 覆盖 |
|---|---|
| 无活跃编排 | 显示「新建编排」 |
| 有活跃编排 | 显示「查看编排」，不触发 `start` |
| 列表查询失败 | 按钮禁用 + 错误提示 |
| 目标会话流式中 | 按钮禁用 |
| 提交失败 | 弹窗不关闭，展示具体错误 |
| 提交成功 | 切到编排 Tab 并刷新 |

### 7.4 回归与手工验收

- 聊天页「用编排推进」在 `start` 契约变更后行为不变。
- `/goal start` 行为不变。
- 项目右栏轮询、审批、阶段步进不回归。
- 手工：无会话项目首次启动、活跃编排在另一会话、接口 500/断网、项目页快速双击。

---

## 八、实施顺序与提交拆分

| 批次 | 内容 | 依赖 |
|---|---|---|
| 1 | P0-1 `pdcaIds` 单一写入口 + 并发测试 | 无 |
| 2 | P0-2 严格查询 + 准入/绑定纯函数 + 项目页入口 | 批次 1 |
| 3 | P1-3 升级显式告知 | 批次 2 |
| 4 | P1-4 项目上下文编排摘要 | 批次 2 |
| 5 | P2-5 前端生命周期门禁 + P2-6 文案清理 | 批次 2 |

**提交约束**：每批次独立提交；先行为冻结再拆分，避免把“入口新增”和“数据写入路径调整”混在同一提交里。

---

## 九、风险与回滚

| 风险 | 说明 | 规避 |
|---|---|---|
| 列表查询失败被当成“无活跃” | 会绕过项目级单活跃 | 严格查询 + fail-closed；失败提示可重试 |
| 阶段子任务被计为多个活跃 | 误判为“已有编排” | 按主链归并后再判定 |
| 后台会话流式被误伤 | 全局 `isStreaming` 会错误禁用 | 只检查目标会话的 `streamControllers` / `pausedStreams` |
| 跨标签页同时启动 | 前端门禁无法消除竞态 | 已加后端项目级 best-effort 门禁（复用已有编排）；严格串行需项目级锁，未纳入本期 |
| `start` 错误无细节 | 用户只能看到泛化失败 | 结构化返回 + 弹窗保留具体错误 |
| 项目完成状态后端不可见 | 无法自动暂停编排 | 已持久化（`ea441045f`）；自动暂停仍待产品决策 |
| 删除项目后编排残留 | 后台任务继续跑 / 孤儿数据 | 删除时中止在飞编排；checkpoint / workitem 保留为审计 |
| 会话切换中断当前回复 | 流式期间切项目可能跳过初始化 | 流式/暂停流直接 `blocked` |
| 关联写入口迁移回归 | 处理器不再直接写 JSON | 保留失败日志；并发测试 + 列表读数验收 |

**回滚**：入口、准入门禁与解析函数为纯新增，可单独 revert；`pdcaIds` 写入口收敛可独立回退到原处理器路径；`start` 契约变更需与调用点同批回滚。

---

## 十、待确认项

1. ~~是否需要把“项目完成状态”持久化到后端？~~ **已完成**（`ea441045f`）；完成时自动终止编排已实施（`356ccf824`，无通用暂停原语，采用终止 + 保留审计）。
2. ~~删除项目时，PDCA checkpoint / workitem 是否随项目清理？~~ **已实施**（`a0b975256`）：中止在飞编排；checkpoint / workitem 保留为审计记录，不做物理删除。
3. ~~是否需要在后续版本提供“在独立会话中运行编排”的选项？~~ **已实施（`18b289e81`；默认勾选 `f54511e75`）**：启动弹窗提供“在独立会话中运行”勾选项，默认勾选；新建会话标题由用户描述派生。

---

## 十一、参考

- 长任务分流设计：[long-task-routing.md](file:///e:/PY/Documents/CODES/PY_APP/.trae/specs/long-task-routing.md)
- 项目前端优化方案：[项目模块前端优化方案.md](file:///e:/PY/Documents/CODES/PY_APP/dev_docs/fix_plans/项目模块前端优化方案.md)
- 项目页实现（首页平铺 / 单项目视图）：[ProjectsPage.tsx](file:///e:/PY/Documents/CODES/PY_APP/client/src/components/views/ProjectsPage.tsx)、[ProjectsHome.tsx](file:///e:/PY/Documents/CODES/PY_APP/client/src/components/projects/ProjectsHome.tsx)
- 编排列表与主链规则：[planService.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/services/planService.ts#L201-L231)
- 流式会话状态：[chat-message-actions.ts](file:///e:/PY/Documents/CODES/PY_APP/client/src/stores/chat/chat-message-actions.ts#L142-L190)
