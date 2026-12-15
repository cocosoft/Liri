# A6-1-2 Office 归位（officeHandlers 端口化 + DocModule 拆分）— 拆批评审方案

> **状态**：✅ **A6-1-2a（mail 域）、A6-1-2b（calendar 域）、A6-1-2c（doc API 域 + DocModule 生命周期服务化）与 A6-1-2d（收尾检查）均已实施（2026-12-15）**。
> **前置**：A6-1-0/1 已实施（2026-12-15，`a6-1-module-migration-20261215.md`）；A6-0 office 复合能力契约已落地；A4 统一生命周期与定义层调度声明已完成。
> **上游方案**：`base-hardening-and-pluginization-20261214.md` §3 A6；`a0-base-hardening-audit-20261214.md` §1.2（doc 行：**需拆**）。
> **门禁约束**：CD01–CD07（删除旧实现走六步核查）；`lint:arch` / `lint:package-independence` / `lint:architecture-boundaries`；每步单测 + 启停实测 + `bun run ci` + `contract:golden`。

---

## 1. 范围与结论先行

**A6-1-2 要解决什么**：Office（doc / mail / calendar）的业务实现已大部分在 `packages/office`，但 app 侧仍残留两块「需拆」耦合：

1. `app/src/modules/doc/api/officeHandlers.ts`（49.9KB / **33 个 `handleXxx`**）：HTTP 解析/响应与业务调用、app 模块单例动态 import 混在一起，并直接依赖 `@modules/infrastructure`（`sendApiError`）、`@modules/tasks`（`CronJobStore`）与 app 侧单例（`DocModule` / `MailModule` / `CalendarModule`）；
2. `app/src/modules/doc/DocModule.ts`（28.9KB，约 800 行）：MCP 直连/降级/健康检查/重连/工具同步/编排接线与 app 全局单例（`globalToolManager` / `getToolRegistry` / `OFFICE_TOOL_GOVERNANCE` / `getCoreAPI`）耦合。

**结论（建议）**：

1. **领域逻辑入包、HTTP 外壳留 app（D1=A / D2=A）**：把每个 handler 的业务部分抽为 `packages/office` 的领域服务（入参/出参为纯数据，依赖经 `ports.ts` 注入）；app 的 `officeHandlers.ts` 只保留 `readBody` / 状态码 / `sendApiError` / 路由兼容外壳，**不保留第二份业务实现**。
2. 按域拆 **3 个独立批次**：`mail` → `calendar` → `doc`（+ `DocModule` 生命周期服务化），每批独立提交、独立验收、可回退。
3. 本轮只做 **A6-1-2a（mail 域）** 评审通过后实施；`calendar` / `doc` 顺次或另排期。

---

## 2. 现状核对（证据，2026-12-15）

### 2.1 `officeHandlers.ts`（33 个导出）

| 域 | 数量 | 导出（示例） | 业务已部分在包内 | app 侧耦合 |
|---|---:|---|---|---|
| doc | 12 | `handleDocStatus/Capabilities/Detect/Undo/Graph/Create/Rename/Delete/Upload/Download`、`handleOfficeCLIStatus/Install` | ✅ `@openliri/office/doc/**`（`OfficeCliInstallService`、`OfficeCLIDetector`、`DocumentGraph`、`officeSentRecorder` 等） | `sendApiError`（`@modules/infrastructure`）、动态 import `../DocModule` 取单例状态、`LOCAL_SERVICE_HOST`、`resolveTenantDbPath` |
| mail | 11 | `handleMailStatus/Config/ConfigRead/ConfigDelete/Send/Inbox/Sent/Search/PatchRead/Delete/Refresh` | ✅ `@openliri/office/email/EmailTool`、`EmailConfigService`、`officeSentRecorder` | `sendApiError`、`CronJobStore`（`@modules/tasks`）、动态 import `../../mail/MailModule`、`resolveTenantDbPath` |
| calendar | 10 | `handleCalendarStatus/List/Add/Update/Delete/Export/Merged/UpdateStatus/BatchStatus/OverdueCheck` | ✅ `@openliri/office/calendar/CalendarTool`、`CalendarMerger`、`CronJobStorePort` | `sendApiError`、`CronJobStore`、动态 import `../../calendar/CalendarModule`、`resolveTenantDbPath` |

共同耦合：所有 handler 直接用 `http.IncomingMessage` / `http.ServerResponse`；文件内自建 `readBody` / `readBodyBuffer` / `extractMailUid` 等 HTTP 辅助函数；错误统一 `handleError` + `sendApiError`。

### 2.2 `DocModule.ts`（约 800 行，需拆）

- **已迁入包内**：`DocOrchestrator` / `DocWorkflowProvider` / `DocPipelineTool` / `TemplateEngine` / `TemplateMarketplace` / `DocChannelHandler` / `ExecutionGuardian` / `MCPRequestQueue` / `OfficeMetrics` / `OfficeAuditLogger` / `OfficeCLIDetector` / `OfficeCLIErrorParser` 均在 `@openliri/office/doc/**`；
- **仍在 app 的耦合**：
  - 全局工具：`globalToolManager` / `getToolRegistry` / `OFFICE_TOOL_GOVERNANCE` / `registerRuntimeToolMeta`（`@modules/tools`）；
  - 运行期 API：`getCoreAPI`（`@modules/runtime/api/CoreAPIImpl`）；
  - 生命周期/状态：`onLoad/onReady/onDestroy`、feature flag `DOC_MODULE`、`status`、`healthCheckTimer`、`reconnectInFlight`、`officeCLIVersion`、`toolCount`、`metaDisposers`；
  - MCP 直连/降级/重连：`tryDirectMcpConnect` / `syncMCPServerTools` / `initFullMode` / `initDegradedMode` / `startHealthCheck` / `_healthTick` / `handleOfficeCLICrash` / `refreshMCPStatus`，动态 import `@openliri/mcp/**`；
  - `shouldReconnectOfficeCli` 纯判定（已有单测）。
- `packages/office/src/office/ports.ts` 已定义 `CronJobStorePort`、`Workflow*Port`、`DocPipelinePorts` 等端口（app 装配注入）—— 本次沿用并扩展（`McpClientPort`、`ToolRegistrarPort`、`FeatureFlagPort`、`ApiErrorResponderPort` 等）。

### 2.3 路由与调用面（不能破坏）

- 33 个 handler 由 `@modules/doc` 桶转出；HTTP 路由通过动态 import `@modules/doc` 调用（如 `app/src/infrastructure/http/handlers/routes/auth-access-routes.ts:384-534` 等）；
- 公共 API 形状、路由路径、HTTP 状态码与错误体（`sendApiError` 口径）必须保持不变；
- `DocModule.getInstance()`、`shouldReconnectOfficeCli`、`onReady/onDestroy` 与 `DOC_MODULE` feature flag 语义保持不变。

---

## 3. 待评审决策点（含推荐）

| # | 决策 | 推荐 | 备选与理由 |
|---|---|---|---|
| **D1** | 拆分边界 | **A：领域逻辑入 `packages/office`（纯数据入参/出参 + 端口注入），app 只留 HTTP 外壳** | B：不搬业务、只把 app 依赖改为端口注入（改动小但 `officeHandlers` 仍 1600 行，不满足 A6「可禁用后剩余仍能起来」的边界目标） |
| **D2** | HTTP handler 是否整段搬包 | **A：只搬领域服务**；`http.IncomingMessage/ServerResponse`、`readBody`、`sendApiError` 留 app 薄壳 | B：整 handler 搬包并注入 `ApiErrorResponderPort`（少写薄壳，但包触碰 HTTP 响应面，且 `sendApiError` 语义需复制）；不推荐 |
| **D3** | 拆分顺序 | **A：`mail` → `calendar` → `doc`**：mail 业务最集中在 `@openliri/office/email`（11 个 handler，主要 app 依赖仅 `CronJobStore` + `MailModule` 单例），风险最低先做 | B：先 `doc`（价值最高但 12 个 handler + DocModule 800 行耦合，风险大）；不推荐作为首批 |
| **D4** | `DocModule` 拆分形态 | **A：抽 `DocLifecycleService` 入 `packages/office`**（端口注入 MCP/Tool/FeatureFlag/Progress/Workflow），app `DocModule` 保留薄 facade + `shouldReconnectOfficeCli` 判定 | B：仅抽 MCP 连接函数、状态仍留 app（半拆，仍双轨） |

---

## 4. 推荐推进步骤

### 4.1 A6-1-2a（mail 域首批，独立提交）

1. `packages/office/src/office/mail/` 新增领域服务（如 `api/mailApiService.ts`）：覆盖 11 个 handler 的业务逻辑，端口从 `ports.ts` 注入（`EmailTool`/`EmailConfigService` 包内已有；新增 `CronJobStorePort` 已有、`MailConfigCryptoPort`/`TenantDbPathPort` 等按需最小化）；
2. `app/src/modules/doc/api/officeHandlers.ts` 中 11 个 mail handler 改为**薄壳**：解析/读取 body → 调包内 service → 写响应/`sendApiError`；不再动态 import `MailModule` 单例（若 service 需要，经端口传入）；
3. `app/src/modules/mail/MailModule.ts` 保留薄生命周期（`onReady/onDestroy`），内部调用 `@openliri/office` 的能力不变；
4. 测试：为 mail 领域服务补单测（mock 端口：配置 CRUD、搜索/读取/删除/发送/刷新、错误分支）；既有 HTTP/路由测试与 `mailChannelHandler.test.ts` 保持全绿；启停实测（`modules.disabled:['mail']`）行为不变；
5. 验收：`bun run ci`、`contract:golden`、`lint:arch`/`lint:package-independence`；`packages/office` 不出现 `@modules/*` import。

### 4.2 A6-1-2b（calendar 域，独立提交）

- 10 个 calendar handler 按同一模式入包（`CalendarTool` / `CalendarMerger` 在包内；`CronJobStore` 走已有 `CronJobStorePort`）；保留 `CalendarModule` 薄生命周期与 `onReady/onDestroy`；
- 验收同 4.1，另覆盖 `handleCalendarOverdueCheck` / `BatchStatus` / `Merged` 等跨日程逻辑。

### 4.3 A6-1-2c（doc 域 + DocModule 拆分，需再次评审）— ✅ 已实施（2026-12-15）

1. 12 个 doc handler 入包（`OfficeCliInstallService`、`OfficeCLIDetector`、`DocumentGraph`、`officeSentRecorder` 已在包内；`LOCAL_SERVICE_HOST` / `resolveTenantDbPath` 经端口注入）；
2. 新增 `packages/office/src/office/doc/DocLifecycleService.ts`（或就近命名）承接：
   - `onReady` 的 feature flag 判定、MCP 直连/降级初始化（`tryDirectMcpConnect` / `initFullMode` / `initDegradedMode` / `syncMCPServerTools`）；
   - 健康检查定时器与重连（`startHealthCheck` / `_healthTick` / `handleOfficeCLICrash` / `shouldReconnectOfficeCli` 一并可入包或保留纯函数导出）；
   - 工具注册/撤销通过 `ToolRegistrarPort`；`getCoreAPI` 进度写入走端口；`resolveOutputDir`/目录扫描经端口；
3. app `DocModule` 变为薄 facade：持有 service 实例，转发 `onLoad/onReady/onDestroy/getStatus/getCapabilities` 等既有公开方法，保持 `getInstance()`、动态 `@openliri/mcp` 加载时机与失败隔离语义；
4. 验收：现有 `shouldReconnectOfficeCli`/`officeHandlers`/doc 相关测试全绿 + 新增 DocLifecycleService 单测（端口 mock）+ 启停实测（`modules.disabled:['doc']` 仍显式失败/缺依赖行为符合 A1 约定）+ `bun run ci`/golden；
5. 删除旧实现前按 CD01–CD06 取证（先摘旧调用入口 → 观察 → 删 `DocModule` 内旧方法体），保留回滚提交。

### 4.4 A6-1-2d（收尾检查）— ✅ 已实施（2026-12-15）

- office 复合能力声明（doc/mail/calendar → `office`）已由 A6-1-0 完成；本阶段补「禁用单域后另两域与基座仍可启动」的启停回归测试与 `lint:package-independence` 检查；
- 若发现 `packages/office` 对 app 的隐式依赖（`@modules/*`），按端口补齐而非在包内反向 import（层向红线）。

---

## 5. 验收、回滚与诚实边界

- **验收（每批）**：单测 + `bun run ci` + `bun run contract:golden` 不退化 + 启停开关实测 + `lint:arch` / `lint:package-independence` / `lint:architecture-boundaries`；
- **回滚**：每域独立提交；app 薄壳与包内服务同提交配对，回退即恢复原 handler 实现，不产生半残双轨；
- **诚实边界**：本方案不改 HTTP API 契约/路由/错误体，不改工具注册清单与名称（media 试点已锁 16 项，office 工具同样以既有治理表为基线），不宣称在 A6-1-2 后模块即由 PluginHost 调度（仍属 A6-4）；若 `DocModule` 拆分中发现 MCP 动态导入生命周期无法在包内保持原时序，则暂停并回退到端口最小化方案（D4 备选）重新评审。

---

## 6. 变更记录

| 日期 | 变更 |
|---|---|
| 2026-12-15 | 初稿：A6-1-2 Office 归位评审方案（耦合证据、D1–D4、mail→calendar→doc 三批拆分与验收） |
| 2026-12-15 | 实施 A6-1-2a（mail 域）：新增 `packages/office/src/office/mail/api/mailApiService.ts`（注入式依赖 `MailApiDeps`；覆盖配置保存校验/连通性/加密、脱敏读取、清除、发送与已发送记录、读标记、搜索、删除归档、刷新、收件箱、已发送列表）；app `officeHandlers` 中 10 个 mail 业务 handler 改薄壳（HTTP 解析/响应/`sendApiError` 留 app），`handleMailStatus` 保留 app 生命周期薄读；新增 `app/tests/mail/mailApiService.test.ts`（9 例）；保持历史默认值/错误语义（含 outlook 未传 smtpHost 落入 gmail 默认分支的既有行为） |
| 2026-12-15 | 实施 A6-1-2b（calendar 域）：新增 `packages/office/src/office/calendar/api/calendarApiService.ts`（`CalendarApiDeps` 注入 CalendarTool 工厂、`CronJobStorePort` 工厂与可选 merger 工厂；覆盖列表过滤排序、新增校验与 reminder 透传、更新/删除/导出、状态校验与批量状态、超时检测、聚合日历且异常时关闭连接）；app `officeHandlers` 中 9 个 calendar 业务 handler 改薄壳（`handleCalendarStatus` 保留 app 生命周期薄读；`handleCalendarMerged` 注入 `new CronJobStore(resolveTenantDbPath())` 端口）；新增 `app/tests/calendar/calendarApiService.test.ts`（7 例） |
| 2026-12-15 | 实施 A6-1-2c（doc API 域）：新增 `packages/office/src/office/doc/api/docApiService.ts`（OfficeCLI 状态/安装、能力快照、CLI 检测、撤销、文档图、创建路由判定、output 目录重命名/删除/上传/下载准备；含路径穿越拒绝与 `DocApiDeps` 注入）；app `officeHandlers` 中 11 个 doc 业务 handler 改薄壳（`handleDocStatus` 保留 app 生命周期/懒加载诊断薄读，admin 鉴权留 app）；新增 `app/tests/doc/docApiService.test.ts`（6 例）。`DocModule` 生命周期/MCP 服务化（`DocLifecycleService`）为剩余子项，待后续实施 |
| 2026-12-15 | 实施 A6-1-2c 剩余子项（DocModule 生命周期服务化）：新增 `packages/office/src/office/doc/DocLifecycleService.ts`（承接 `onLoad/onReady/onDestroy`、Feature Flag 判定、OfficeCLI 检测/版本兼容、MCP 直连/降级/工具同步、健康检查与 3 次指数退避重连、`office:workflow`/`office:doc-pipeline` 工具注册与治理元数据登记、workflow seam Provider 注册、能力报告与输出目录扫描；`shouldReconnectOfficeCli` 一并迁入并导出）；`packages/office/src/office/ports.ts` 新增 `DocLifecyclePorts`/`OfficeMcpPort`/`DocToolManagerPort`/`FeatureFlagPort`/`DocOfficeCliDetectionPort`/`DocAuditPort`/`OfficeToolGovernancePort` 与 `WorkflowEnginePort`（`DocPipelinePorts.getWorkflowEngine` 升级）；app 新增 `app/src/modules/doc/docLifecyclePorts.ts`（用动态 `import('@openliri/mcp/**')` 适配 MCP 端口，保持懒加载时机与失败隔离），`app/src/modules/doc/DocModule.ts` 由约 800 行薄化为 facade（转发既有公开 API、保留 `getInstance()`/`shouldReconnectOfficeCli` 导出/只读组件访问面）。CD01–CD06 取证：旧方法均为 `private`，全仓无外部消费者（仅 `DocModule` 自身与测试经窄化 cast 访问 `createPipelineTool`）；公开面、工具名与注册顺序、日志/状态机与动态导入时序不变；删除旧方法体与对偶 facade 同提交（回退即恢复原实现，独立回滚路径）。新增 `app/tests/doc/docLifecycleService.test.ts`（11 例，端口 mock 覆盖 flag 关闭/完整/降级/回退 MCP/注册失败/状态刷新/健康检查重连/重试降级/输出目录扫描/工具元信息）；既有 doc/office 相关测试 119 例通过，`typecheck`、`lint:package-independence`、`lint:architecture-boundaries`、`lint:doc-code`、`lint:arch`、`lint:state-ratchet`、`lint:size`/`fn-size`/`complexity` 通过 |
| 2026-12-15 | 实施 A6-1-2d（收尾检查）：新增 `app/tests/modules/officeDomainDisableRegression.test.ts`（8 例，真实 `MODULE_DEFINITIONS` + `ModuleEnablement` + `ModuleInitializer`、注册表 fake）：分别禁用 `doc`/`mail`/`calendar` 单域后，另两域保持启用、可注册并按需初始化，被禁域显式 `MODULE_DISABLED` fail-fast，基座 CRITICAL essential 正常启动；另覆盖三域全禁仍可启动基座、禁用单域不影响 deferred 调度收集；`packages/office` 复核无 `@modules/*` 运行期/类型导入（仅注释说明端口来源），`lint:package-independence` 命中 0 处 / 0 个文件、`lint:architecture-boundaries` 通过；`typecheck` 通过 |
