# 会话隔离加固专项方案

> 日期：2027-01-01
> 状态：Phase A–C 已实施并验证（Phase D 沿用并行方案 Phase 2–5，未在本轮实施）
> 关联方案：[parallel-sessions-isolation-solution-20270101.md](./parallel-sessions-isolation-solution-20270101.md)（并行执行、前后端状态解耦、工作区隔离）
> 关联 Issues：[#2862](https://github.com/cocosoft/Liri/issues/2862)、[#2863](https://github.com/cocosoft/Liri/issues/2863)、[#2864](https://github.com/cocosoft/Liri/issues/2864)、[#2865](https://github.com/cocosoft/Liri/issues/2865)、[#2866](https://github.com/cocosoft/Liri/issues/2866)、[#2867](https://github.com/cocosoft/Liri/issues/2867)、[#2868](https://github.com/cocosoft/Liri/issues/2868)

---

## 0. 为什么需要单独一份会话隔离方案

需要。现有 `parallel-sessions-isolation-solution-20270101.md` 解决的是「N 个会话并行执行不中断 + 视图/控制流解耦 + 候选工作区隔离」，其 §2.2 明确把「多租户安全边界」列为非目标；它已经把 Phase 0（切换不中止）、Phase 1（session/control + per-session runtime）和工作区账本推进完成，但没有系统覆盖第四轮审查暴露的**隔离横切面**：

- **存储/租户隔离**：剪枝器绕过 principal 分区存储；外部导入可直接读取服务端任意路径（#2862、#2864）。
- **生命周期/清理隔离**：清空会话时临时会话被删除，却因 `ledgerTargets` 来源过滤缺失而不在 `deletedIds` 中，导致投影缓存、账本、`session:cleared` 漏清理（#2865）。
- **客户端状态隔离**：会话列表降级缓存只写不失效，断网回退把已删会话/旧标题重新暴露（#2866）。
- **队列/幂等隔离**：启动失败重入队生成新 `inputId` 却沿用旧 `idempotencyKey`，幂等查询命中旧 `admitted` 项（#2868）。
- **读路径错误隔离**：压缩事件文件缺失时，gunzip 源流错误没有被 Promise 化，可能越过上层降级逻辑成为未捕获错误（#2867）。
- **外部导入幂等账本隔离**：ledger 读改写无锁、直接覆盖写，并发导入可重复建会话并覆盖账本（#2863）。

这些问题分散在 HTTP handler、session gateway/pruner、前端 service、队列内核与存储读取层；如果逐个打补丁，容易出现「修了 A 入口，B 入口仍绕过」的碎片化回归。因此需要一份专门的隔离边界与验收方案，把 **owner、唯一入口、必须成立的不变量、分期修复与回归矩阵** 固定下来。

**与既有方案的分工（避免重复）：**

| 方案 | 负责范围 |
|---|---|
| `parallel-sessions-isolation-solution-20270101.md` | 并行执行不中断、执行泵与 SSE 解耦、session/control、前端 per-session store、工作区 worktree/lease（Phase 2–5 及工作区隔离） |
| 本方案 | 会话数据/存储/租户隔离、生命周期与清理一致性、客户端缓存与状态隔离、输入队列幂等隔离、读路径错误隔离；并给并行方案中的工作区隔离提供统一隔离边界约束 |

本方案不重复设计执行泵、调度器、worktree 创建算法；涉及这些内容时直接引用既有方案对应章节。

---

## 1. 已具备的隔离基础（2027-01-01）

以下能力已在上一阶段落地并经过验证，本方案在其上加固，不推倒重来：

- **执行与连接解耦（Phase 0）**：新建/切换会话只 `detachAndFlush()`，不中止旧任务；后端 `graceMs > 0` 断开只进入后台继续，只有显式 stop 才中止。
- **会话控制流（Phase 1）**：Host-wide `session/control` 提供 `baseline` / `update` / `remove`，带 `epoch` / `revision`；前端 `sessionControlStore` 按 sessionId 分桶，`sessionRuntimeStore` 保存本地运行时桶。
- **多工作区账本**：`ProjectStore.reconcileSessionIds` 与前端 `projectSessionLedger` 已接通，项目首页可按账本展示多工作区会话。
- **清理链路部分修复**：`#2848` 已在 `sessionControl.ts` 中处理 `session:cleared` 的 `sessionIds`，但前提是清空 handler 必须把实际删除的临时会话放进 `deletedIds`（见 §3）。
- **尚未完成**：per-session worktree/shadow + 文件 lease、后台 job 隔离、调度配额、自动恢复（均沿用既有并行方案 Phase 2–5）。

---

## 2. 目标与非目标

### 2.1 目标

1. **租户/身份隔离**：任何会话读写、删除、清空、剪枝、外部导入都必须以当前请求 principal 的作用域为边界；无权限路径 fail-closed。
2. **生命周期隔离**：删除/清空/批删/剪枝只影响目标会话集合，并且**所有下游副作用**（磁盘、内存、ledger、投影缓存、控制态、SSE、级联资源）作用于同一集合。
3. **状态隔离**：客户端缓存、列表、侧栏、控制流、运行时桶均按 sessionId/查询作用域隔离；变更后不返回幽灵数据。
4. **队列/幂等隔离**：输入队列与幂等键只归属目标会话与目标输入项；重试不遮蔽真实 queued 项，不跨会话/跨条目串用。
5. **读路径隔离**：会话存储读取/解压/解析失败只影响该会话的请求或明确降级，不产生未捕获流错误或全局崩溃。
6. **工作区隔离（引用既有方案）**：Git 写任务按会话 worktree，非 Git 写任务 shadow/overlay + 路径 lease；清理前快照可恢复（既有方案 §3.3）。
7. **可验证**：每条隔离不变量都有对应单测/回归或真机验证点，不以「看起来没问题」关闭。

### 2.2 非目标

- 不在本方案内重新设计 Phase 0/1 的执行泵/控制流；只补隔离边界与回归。
- 不首期实现完整 remote/cloud 执行容器（保留 `session.executionTarget` 扩展点）。
- 不要求同一会话内并行多个用户 turn；同一会话仍为单 active turn（既有不变量 PS-3）。
- 不把单机本地身份强行改成多租户行为；本地身份保持既有可用性，已认证/非本地身份必须走严格 scoped 存储。

---

## 3. 隔离边界总表

| 隔离面 | 唯一 owner / 入口 | 当前缺口与证据 | 目标行为 | Issue |
|---|---|---|---|---|
| 租户/存储 | `SessionGateway` + `ScopedStorageRegistry` 当前 principal 存储 | `SessionPruner` 用共享 `this.storage`，无 principal/owner 过滤；剪枝只按 `updatedAt` 判活跃 | prune 走 `store()` / 按 principal 分区；删除前排除权威活跃态 | #2864 |
| 外部文件边界 | 会话导入 HTTP handler + 统一路径 containment 工具 | `sourcePath` 仅校验文件/10MB，直接 `stat/readFile`，无 realpath/租户根校验 | 路径必须落在允许根内，realpath 后校验；越界 403/400 | #2862 |
| 外部导入幂等账本 | 导入 handler + ledger 存储 | ledger 读改写无锁、直接覆盖写；并发可重复建会话/丢条目 | 串行锁 + 原子替换 + 锁内二次去重 | #2863 |
| 生命周期/清理 | `SessionLifecycleManager.clearAllSessions` + HTTP mutation handler | `ledgerTargets` 取 `listSessions()`（过滤临时会话），实际清空含临时会话 | 统一返回/使用实际 `deletedIds`，含临时会话，全链路同一集合 | #2865 |
| 客户端列表缓存 | `client/src/services/sessionService.ts` | `sessionListCache` 只写不失效，回退返回已删会话/旧标题 | 列表可见变更成功后失效缓存；降级缓存不反事实 | #2866 |
| 输入队列/幂等 | `session-input-queue-handler` + `SessionInputQueue` + steer handler | 重试新 `inputId` 沿用旧 `idempotencyKey`，查询先命中旧 admitted 项 | 明确幂等键归属：重试生成新键或查询面向最新 queued 项 | #2868 |
| 存储读路径 | `jsonlSessionFs.readMaybeCompressedBuffer` / `JsonlSessionPersistence` | `pipe()` 未转发源流 error；缺 `.gz` 时 ENOENT 不按 Promise rejection 传回 | 使用 `stream/promises.pipeline`，ENOENT 可被上层捕获并降级 | #2867 |
| 工作区写隔离 | 既有并行方案 §3.3（worktree/overlay/lease） | 同工作区多会话目前共享 `sandboxPath`，无自动 per-session worktree | 沿用既有方案 Phase 4：pre-step worktree/lease + 快照恢复 | 既有方案 |

---

## 4. 核心不变量（SI）

| 编号 | 不变量 | 单一判定点 / 要求 | 失效信号 |
|---|---|---|---|
| SI-1 | 会话存储/删除/剪枝/导入读取必须受当前 principal 作用域约束；路径必须 realpath 后位于允许根内 | `ScopedStorageRegistry.forCurrentPrincipal()` + 统一路径 containment 判定 | 非本地身份访问共享根/越界路径仍成功；出现第二套分区判定 |
| SI-2 | 删除/清空/批删/剪枝的目标集合 = 实际成功删除集合 = 所有下游副作用集合（含临时会话） | 生命周期删除返回实际 `deletedIds`；HTTP 层按同一集合清理 | 磁盘已删但投影缓存/账本/控制态/广播仍有残留，或反之 |
| SI-3 | 会话列表与运行态按 sessionId / 查询作用域隔离；变更后不得用旧缓存覆盖已确认的新事实 | `sessionService` 失效策略 + `sessionControlStore` remove/baseline + per-session runtime | 断网回退/切换后出现已删会话、旧标题、错误会话状态 |
| SI-4 | 输入队列与幂等键只命中同一会话、同一语义输入项；重试不遮蔽真实 queued 输入 | `SessionInputQueue` 幂等查询 + input queue handler 重试路径 | 同 key 查询返回 `queued:false` 但存在 queued 项；跨会话幂等串用 |
| SI-5 | 会话存储/解压/解析错误必须被限制在该请求/会话内，按错误类型显式上抛或降级，禁止未捕获流错误 | `readMaybeCompressedBuffer` 使用 Promise 化 pipeline；上层 catch 明确 ENOENT | 缺文件触发 `uncaughtException` 或请求悬挂 |
| SI-6 | 同会话单 active turn/writer；跨会话执行互不中断；订阅断开不得中止后台任务 | 既有 PS-1–PS-5（daemon `SessionRunRegistry` / control stream） | 切换/断开/新建后旧会话出现 `aborted`；同一会话并发双写 |
| SI-7 | 工作区写操作按会话隔离：Git worktree / 非 Git shadow + 文件 lease；未就绪写操作 hold 或拒绝 | 既有并行方案 §3.3；文件 lease / pre-step hold | 两会话并发写同一文件静默覆盖；worktree 未就绪即执行写工具 |
| SI-8 | 隔离相关失败可观测、可归因：拒绝/越权/降级有明确错误码或日志，不静默吞掉 | handler/网关/存储统一 `handleError` 与事件广播 | 越界请求返回成功；降级无日志；用户状态与后端不一致 |

---

## 5. 分阶段实施计划

### Phase A — 安全边界止血（P0/P1，立即）

**目标：先封住可越权读取与误删。**

1. **#2862 外部会话导入 `sourcePath` 边界**
   - 在读取前解析 `realpath`，限制在允许根内（如受作用域的导入/临时目录或当前 principal 工作区根），拒绝符号链接逃逸、目录、父级穿越；越界返回 403/400。
   - 复用现有 `isPathWithin` / `resolveScopedWorkspaceRoot` 类判定，不新增第二套分区实现；保留 `inline content` 路径。
   - 回归：越界绝对路径、`../`、符号链接指向外部、跨租户路径均拒绝；合法根内文件仍可导入。
2. **#2864 `SessionPruner` 租户与活跃保护**
   - `pruneNow` / 定时 prune 改为使用当前 principal 的 `store()` 结果，并按 `owner` 过滤（本地身份保持兼容语义）。
   - 删除候选排除权威活跃会话：优先查 `ChatManager.isSessionStreaming` / 执行登记 / attach hub；`updatedAt` 只作辅助，不再作为唯一活跃判据。
   - 回归：活跃流会话即使超过 60 分钟也不删；租户 A 触发 prune 不影响租户 B/本地共享存储。
   - 同步排查：是否还有其它 session 入口直接使用 `this.storage` 而绕过 `store()`，发现即登记/修复。

**验收：** `app` 相关单测 + `bunx tsc --noEmit -p tsconfig.json`；`#2862/#2864` issue 附验证证据与边界说明。

### Phase B — 生命周期清理与账本一致性（P2）

3. **#2865 `clearAllSessions` 实际删除集合**
   - 让 `clearAllSessions` 返回实际成功删除的 sessionId 集合（至少包含 `includeTemporary: true` 的临时会话，排除删除失败项）；或 handler 使用与生命周期一致的口径收集目标。
   - HTTP 层以该集合统一执行：`updateWorkspaceSessionLedger(..., 'detach')`、`clearSessionProjectionCache(id)`、`session:cleared { sessionIds }`、部分失败时逐条 `session:deleted`。
   - 回归：存在临时会话时清空，`deletedIds` 含临时会话，投影缓存被清，前端控制态条目被移除；部分失败时只清理真实删除项。
4. **#2863 外部导入 ledger 并发安全**
   - 对 ledger 读写加串行锁，锁内完成二次去重 + 记录；写入使用「临时文件 + rename」原子替换；写失败显式记录并保持会话/ledger 一致策略。
   - 回归：`Promise.all` 并发导入同一 source 只创建 1 个会话；并发导入不同 source 后两条 ledger 记录都在。

**验收：** 上述回归测试通过；typecheck 0 错；不改动不相关清理路径。

### Phase C — 客户端状态、队列幂等与读路径隔离（P2）

5. **#2866 前端 `sessionListCache` 失效**
   - delete / rename / clearAll / archive / batch-delete / 元数据更新等列表可见变更成功后，使对应缓存失效（或整体清空）；降级缓存不反事实。
   - 回归：先 `list()` 填充缓存，再删除/重命名成功后模拟 HTTP/Tauri 不可用，回退结果不含已删会话且标题为新值。
6. **#2868 输入队列重试幂等**
   - 重试入队创建新 `inputId` 时不得沿用旧 `idempotencyKey` 导致命中旧 `admitted` 项；明确幂等键语义（每输入项唯一，或查询优先最新 `queued` 项），保证调用方重试拿到真实 queued 状态。
   - 回归：`deliver` 失败后存在新 queued 项；用原幂等键重试返回 `queued:true` 指向重试项且不重复入队。
7. **#2867 解压读路径错误处理**
   - `readMaybeCompressedBuffer` 改用 `stream/promises.pipeline` 等 Promise 化方式，使 `.gz` 缺失的 ENOENT 能被上层 catch；上层按既有语义降级为空 buffer。
   - 回归：plain 与 `.gz` 均不存在时 Promise reject `ENOENT` 且无未捕获 error；`JsonlSessionPersistence` 迁移路径降级仍生效。

**验收：** `client` 相关测试 + `app` 相关测试 + 双端 typecheck；前端回归用 `bun run test -- ...`（不用 `npx vitest` 规避 EOVERRIDE）。

### Phase D — 工作区/并行隔离续篇（引用既有方案）

- 沿用 `parallel-sessions-isolation-solution-20270101.md` Phase 2–5：
  - per-session worktree / 非 Git shadow / 文件 lease；
  - 后台 `SessionJobRegistry`、调度配额、自动恢复；
  - 多客户端/多标签控制流收敛。
- 本文档只补约束：任何工作区写入必须遵守 SI-7；清理/归档前保存快照；不存在「工具层绕过 lease 直写共享目录」的第二条路径。

---

## 6. 关键实现约束（给修复者）

1. **先查已有实现（CS01）**：路径 containment、principal 分区、投影缓存清理、ledger detach、session/control remove 都已有设施，优先复用/扩展，禁止新建第二套并行机制。
2. **删除/清空不要复制两套会话集合逻辑**：以生命周期层实际删除结果为准，HTTP 层只消费结果，避免再次出现 `listSessions()` 过滤口径与 `clearAllSessions()` 不一致。
3. **活跃判定以权威运行态为准（CS02）**：禁止用标题/时间戳/字符串推断「是否运行中」；pruner 使用 `isSessionStreaming`/执行登记/attach 等持久或权威字段。
4. **幂等键语义必须单一**：修改重试路径或查询路径时，同时明确同一 key 在 `admitted` 与 `queued` 并存时的语义，并补测试锁定。
5. **错误不得静默**：路径越界/租户不匹配要显式 4xx 并记录；存储降级按上层现有 ENOENT 语义处理；不得用 try/catch 吞掉后返回成功。
6. **安全 default-deny**：外部导入和剪枝按 fail-closed 思路，无法确认归属/路径时拒绝而不是放行。

---

## 7. 测试与验收矩阵

| 场景 | 预期 | 对应不变量 | 关联 Issue |
|---|---|---|---|
| 外部导入 `sourcePath` 指向工作区外/父级/符号链接/其他租户文件 | 拒绝（403/400），不读取文件 | SI-1 | #2862 |
| 并发导入同一 source / 不同 source | 同源只建 1 个会话；ledger 无丢失 | SI-1/SI-2 | #2863 |
| 活跃会话运行超过 active buffer 后触发 prune | 会话保留，不删磁盘 | SI-1/SI-6 | #2864 |
| 租户 A 调 prune / 清空 | 租户 B 与本地会话不受影响 | SI-1 | #2864 |
| 存在临时会话时清空全部 | `session:cleared.sessionIds` 含临时会话，投影缓存/控制态清干净 | SI-2/SI-3 | #2865 |
| 删除/重命名后网络通道不可用再 list | 不返回已删会话/旧标题 | SI-3 | #2866 |
| 启动失败重试后按原 idempotencyKey 再请求 | 返回 `queued:true` 指向重试项，不重复入队 | SI-4 | #2868 |
| plain 与 `.gz` 均缺失时读取事件 | Promise reject ENOENT，无 uncaughtException；上层可降级 | SI-5 | #2867 |
| 切换/新建会话时另一会话长任务运行 | 后台继续运行，不被 abort | SI-6 | Phase 0 回归 |
| 两会话并发写同一工作区文件 | 按 worktree/lease 隔离或显式冲突，不静默覆盖 | SI-7 | 既有方案 Phase 4 |

**通用门禁：**

- `app`：相关 `bun test <files>` + `bunx tsc --noEmit -p tsconfig.json`
- `client`：`bun run test -- <files>` + `bunx tsc --noEmit -p tsconfig.json`
- 涉及真实浏览器交互的回归（多工作区/切换/清空/确认无 404 与状态错乱）需真机复测并留证据；
- 修复完成后在对应 issue 追加验证命令、结果与遗留边界，不静默关闭。

---

## 8. 风险与开放决策

| 风险/决策 | 说明 | 建议 |
|---|---|---|
| 本地身份兼容 | 本地/桌面/CLI 当前共享根存储与既有行为绑定；改为严格 scoped 可能破坏现有会话可见性 | 本地身份继续走共享存储，但活跃保护与路径边界同样生效；仅非本地 principal 强制分区隔离 |
| prune 活跃判据 owner | `SessionPruner` 属于 service 层，不能反向依赖 app 层 `ChatManager` | 通过既有端口/回调注入 `isSessionStreaming` 或活跃会话查询；禁止在 pruner 内直接 import app 实现 |
| worktree 隔离周期 | per-session worktree 是较大独立工程，不只影响会话系统 | 沿用既有并行方案 Phase 4，不在本次 P0/P1 止血中混做；但修复路径/lease 时预留 `session.executionTarget` |
| 多端同时操作同一会话 | 单写者仍是 daemon；客户端只发受控命令 | 复用 Phase 0/1 的 `session/control` 与 CAS 审批，不新增客户端直写路径 |

---

## 9. 关联 Issue 与推进顺序

1. **#2862**（P0）外部导入任意文件读取 — Phase A
2. **#2864**（P1）SessionPruner 租户/活跃保护 — Phase A
3. **#2865**（P2）clearAll 临时会话与实际 deletedIds — Phase B
4. **#2863**（P2）外部导入 ledger 并发 — Phase B
5. **#2868**（P2）输入队列重试幂等 — Phase C
6. **#2867**（P2）gunzip 源流错误 — Phase C
7. **#2866**（P2）前端 sessionListCache 失效 — Phase C

> 备注：本方案落盘后，后续每完成一项修复，在对应 Phase 下更新状态并附测试证据；与 `parallel-sessions-isolation-solution-20270101.md` 的重叠部分以既有方案为准，本方案只补充隔离不变量与缺口闭环。

---

## 10. 实施与验证记录（2027-01-01）

### Phase A（已完成）
- #2862：`session-import-scope` 路径 realpath + scoped allowed roots containment；越界/穿越/符号链接 403/400。测试：`app/tests/session/sessionExternalImportScope.test.ts`。
- #2864：`SessionPruner` 按当前 principal `getStorage()` 与 owner 过滤，权威活跃探针 `isSessionActive` fail-closed。测试：`app/tests/session/sessionPrunerIsolation.test.ts`。

### Phase B（已完成）
- #2865：清空目标/剩余校验统一 `includeTemporary: true`，临时会话进入 `session:cleared.sessionIds` 并 detach/清投影缓存。测试：`app/tests/session/sessionClearAllLedger.test.ts`（含 `#2865` 临时会话用例）。
- #2863：导入 handler 全程串行队列；ledger 写入改用 `writeFileAtomic`（唯一 tmp + rename）。测试：`app/tests/session/sessionExternalImportConcurrency.test.ts`（同源并发仅 1 会话、异源两条 ledger、无 .tmp 残留）。

### Phase C（已完成）
- #2866：`sessionListCache` 删除/重命名/归档/清空后移除/更新/清空缓存。测试：`client/src/services/__tests__/sessionService.cacheInvalidation.test.ts`。
- #2868：`findQueuedInputByIdempotencyKey` 优先返回最新 queued 项。测试：`app/tests/session/sessionInputQueue.test.ts`（`#2868` 用例）。
- #2867：`readMaybeCompressedBuffer` 使用 `stream/promises.pipeline`；缺 plain+`.gz` reject ENOENT 且无未捕获 error。测试：`app/tests/session/jsonlSessionFsCompressedError.test.ts`。

### 本轮验收命令与结果
- `app`：`bun test tests/session/sessionExternalImportScope.test.ts tests/session/sessionPrunerIsolation.test.ts tests/session/sessionExternalImportConcurrency.test.ts tests/session/sessionClearAllLedger.test.ts tests/session/jsonlSessionFsCompressedError.test.ts tests/session/sessionInputQueue.test.ts` → **19/19 pass**。
- `client`：`bun run test -- src/services/__tests__/sessionService.cacheInvalidation.test.ts` → **3/3 pass**。
- `node app/node_modules/typescript/bin/tsc --noEmit -p app/tsconfig.json` → 0 错；`client` `tsc --noEmit` → 0 错。
- `bun run scripts/lint-architecture.ts` → 全部通过。
- 追加硬化/回归提交：`bb9f50643`（#2863 原子写 + #2863/#2865/#2866/#2867/#2868 回归测试）。

### 遗留边界
- Phase D 的 per-session worktree/shadow + 文件 lease、后台 SessionJobRegistry、调度配额与自动恢复沿用 `parallel-sessions-isolation-solution-20270101.md` Phase 2–5，未在本轮实施；SI-7 仍需在后续工作区隔离阶段验证。
