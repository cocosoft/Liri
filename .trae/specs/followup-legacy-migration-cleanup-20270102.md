# 后续待执行任务：旧迁移清理与全量验收（2027-01-02）

## 背景与前置状态

- 主任务 `session-correctness-optimization-from-xla-paper-20270101.md` 已全部落地，阶段 A–E 均完成。
- Issue `#2932`（旧版本残留与旧链 fallback 清理）已关闭。
- 当前已同步到 `main`：`701352d5b1`；工作区应保持干净后再开始。
- 用户已明确授权：当前仅本地开发、旧数据可清理，**无需兼容旧版本、无需数据迁移**。
- 约束：
  - 每项独立提交，使用 path-limited 提交，禁止 `git add -A`/`git add .`；并发工作区中不得混入他人文件。
  - 删除前先 `git grep` 检查引用，必要时同步退休/迁移对应测试。
  - 每项完成后运行相关定向测试与 `tsc`。
  - **不要删除仍属于当前能力的迁移**：
    - `LlamaCppServerManager.migrateModels` / `POST /v1/llama/migrate`（当前模型迁移功能）；
    - `notebook-store.migrateSnapshotKey`（当前 notebook 重命名功能）；
    - 会话内核格式演进 `SessionFormatV2Migration` / `kernelFormatMigration*`（当前格式能力，不是旧数据兼容迁移）。

## 后续任务清单

### 1. ✅ 已完成（2027-01-02）：清理任务数据库旧列迁移

涉及文件：
- `app/src/tasks/db/GoalMetricsService.ts` 中的 `_migrateSchema`
- `app/src/tasks/db/SqliteTaskStore.ts` 中的 `migrateSchema`
  - 包含列兼容、`migrateUsageOwnerKey`、`migrateKanbanColumn`、旧 `work_items` 空表退役等逻辑

执行要求：
- 检查当前 `schema.ts` 及建表语句是否已包含所有最新列/索引；缺失的列先补到当前 schema。
- 移除启动时对旧库执行的 `ALTER TABLE`/补列/旧表清理分支。
- 若旧测试专门验证存量库补列，退休该测试；保留当前新建库与业务行为测试。
- 同步清理相关过时注释（如“存量库补列”等）。

验收：
- `bun test` 覆盖 tasks/db 相关测试通过；
- `tsc --noEmit -p app/tsconfig.json` 通过；
- 新建数据库初始化、任务状态读写、goal metrics 写入行为不变。

**结果（2027-01-02）**：删除 `GoalMetricsService._migrateSchema`；删除 `SqliteTaskStore.migrateSchema`（含 task_states/usage_records/kanban_cards 补列、migrateUsageOwnerKey/migrateKanbanColumn）与 `retireDeadWorkItemsTable`；将 `idx_usage_owner`、`idx_kanban_owner`/`idx_kanban_team`/`idx_kanban_deleted` 移入 `TASKS_SCHEMA`/`KANBAN_SCHEMA`；`workItemsTableRetirement.test.ts` 仅保留新库 schema 断言；新增 `taskSchemaIndexes.test.ts`；`goalMetricsService.test.ts` 注释同步。验证：goalMetrics/workItems/taskSchemaIndexes 5 pass；`tests/tasks` 1588 pass / 5 fail（cronExecutionModePersistence、pdcaStepVerdict、planDrivenStepDependency，均为既有/外部，且不导入 tasks/db）；app tsc 0；lint:env-access / arch（0 错 1 警告为外部 modelRoutingGuard.ts）/ doc-code 通过。提交：`refactor(tasks): remove legacy task DB migrations`。

### 2. ✅ 已完成（2027-01-02）：清理 ChannelRegistry 旧 `owner_key` 列迁移

涉及文件：
- `packages/channels/src/channels/registry/ChannelRegistry.ts`：`migrateOwnerKeyColumn`

执行要求：
- 确认当前建表语句已包含 `owner_key` 列。
- 删除 `migrateOwnerKeyColumn` 及其调用。
- 检查 channels 相关测试是否依赖旧库迁移；如仅覆盖迁移，退休或改为当前 schema 断言。

验收：
- 频道配置读写、按 owner 隔离查询测试通过；
- `tsc --noEmit -p app/tsconfig.json` 通过（如涉及包级类型检查一并执行）。

**结果（2027-01-02）**：确认 `createTable` 的 `channel_configs` DDL 已含 `owner_key`；删除 `migrateOwnerKeyColumn()` 及 `initPersistence()` 调用；`handleError` 保留（其他路径仍用）。验证：`bun test tests/channels` → 831 pass / 0 fail；app / channels tsc 0。提交：`refactor(channels): remove legacy owner_key column migration`。

### 3. ✅ 已完成（2027-01-02）：评估并清理 CacheSystem 旧缓存格式迁移

涉及文件：
- `packages/infra/src/cache/CacheSystem.ts`：`migrateCache`、`migrateVersion` 及相关旧格式分支
- `packages/infra/src/config/types.ts` 中可能的 `migrationVersion` 字段（先确认是否还有其他使用者）

执行要求：
- 先检查这些逻辑是否仍服务于当前缓存版本能力；若确认只是历史格式兼容，按无兼容策略删除。
- 若删除 `migrationVersion`，先 `git grep` 清理所有生产与测试引用。
- 保留当前缓存持久化、失效、容量控制行为。

验收：
- cache/config 相关测试通过；
- `tsc --noEmit -p app/tsconfig.json` 通过。

**结果（2027-01-02）**：确认 `CACHE_VERSION = MIN_MIGRATABLE_VERSION = 1` ⇒ `migrateCache` 仅接受与当前版本相同的缓存（分支不可达）；删除 `migrateCache`、`MIN_MIGRATABLE_VERSION` 与空实现 `migrateVersion`；`loadCacheFromDisk` 版本不匹配直接返回空缓存（不写盘迁移）。删除 `InternalState.migrationVersion` 字段及测试 JSON 中的 4 处旧标记（生产/测试引用清零），同步注释。验证：`tests/config` + 15 个 cache 测试文件 270 pass / 0 fail；`ConfigMigrationV3.test.ts` 4 pass；app / infra tsc 0；lint:env-access / arch（0 错 1 警告为外部 modelRoutingGuard.ts）通过。提交：`refactor(cache): remove legacy cache and config version migrations`。

### 4. ✅ 已完成（2027-01-02）：清理 MemoryStore 旧扁平文件迁移

涉及文件：
- `packages/infra/src/memory/stores/MemoryStore.ts`：`migrateFlatFiles` 及其在 `ensureMemoryDirExists` 中的调用
- 如有 `memoryStoreLegacyFileFallback` 等旧文件兼容测试，一并检查是否应退休

执行要求：
- 删除 `migrateFlatFiles` 及调用；保留 `global/`、`sessions/` 目录创建和当前 memory 读写行为。
- 若历史旧测试仅验证旧扁平文件迁移，退休测试；不要删除当前 memory 功能覆盖。

验收：
- memory 相关测试通过；
- `tsc --noEmit -p app/tsconfig.json` 通过。

**结果（2027-01-02）**：确认 `migrateFlatFiles` 无源码/测试引用；删除该私有方法及 `ensureMemoryDirExists` 中的调用，保留 `global/`、`sessions/` 目录创建与 `fs` 导入（其他方法仍使用）。未发现需退休的旧扁平文件兼容测试。验证：`bun test tests/memory` → 630 pass / 1 fail（既有/外部 `memoryDreamKnowledgeSync` 旧水位，与本项无关）；app / infra tsc 0。提交：`refactor(memory): remove legacy flat-file migration`。

### 5. ✅ 已完成（2027-01-02）：删除仓库一次性证据迁移脚本

涉及文件：
- `scripts/migrate-evidence-to-jsonl.ts`
- 引用处：
  - `scripts/gen-evidence-views.ts` 中提示文案
  - `scripts/lib/evidenceStore.ts` 顶部注释

执行要求：
- 删除脚本文件；
- 更新引用该脚本的错误提示/注释，避免后续误执行；
- 其余证据视图生成/校验脚本保持现状（如有专门测试请运行）。

验收：
- `git grep "migrate-evidence-to-jsonl"` 仅剩必要历史记录或为空；
- 相关 scripts 类型检查/测试通过。

**结果（2027-01-02）**：删除 `scripts/migrate-evidence-to-jsonl.ts`；`gen-evidence-views.ts` 的 CHANGELOG 锚点报错改为提示检查 `EVIDENCE-VIEWS` 锚点与 `evidence-detail.jsonl`（不再指向已删除脚本）；`evidenceStore.ts` 顶部“使用者”注释移除一次性迁移并列出当前 `gen-evidence-views.ts` / `lint-evidence-views-drift.ts`。`git grep` 仅剩历史归档 `evidence-detail.jsonl` 与计划文档。验证：`typecheck:scripts`、`typecheck:root-scripts` 均 exit 0。附注（既有、非本项）：`lint:evidence-views-drift` 报 `fix-evidence-registry.json` 与生成结果不一致（首个差异为 `SecurityIntegration.ts`/`SecurityPermissionView.ts`，相关文件工作区无改动）；`lint:evidence-linewidth` 报此前 CFG-5 生成的 `env-naming-registry.md` 超宽行未入棘轮（留待 #7 全量验收处理）。提交：`chore(scripts): remove one-shot evidence migration script`。

### 6. ✅ 已完成（2027-01-02）：旧兼容注释与残留引用清理

执行要求：
- 搜索会话/聊天旧链代码中的 `messages.jsonl`、`legacy session.json`、`旧链`、`legacy` 等注释，清理已失实的旧链描述。
- 不删除仍承载当前行为的事件日志/投影说明；只更新过时注释与已无引用的辅助代码。
- 若发现新的旧兼容分支，按同样规则“先搜索引用 → 删除 → 更新测试 → 提交”。

验收：
- 无新增行为回归；
- 相关定向测试与 `tsc` 通过。

**结果（2027-01-02）**：
- 旧兼容分支：删除 `inboxChannelReply.ts` 中 `inbox_reply_deadletter` 的 `ALTER TABLE ... ADD COLUMN owner_key` 旧库补列及告警（建表 DDL 已含 `owner_key`）；同步 `app/tests/channels/inboxDeadLetterOwnerScope.test.ts`（只断言 CREATE/INSERT 带 `owner_key`，并断言无 ALTER 补列）。删除 `SettlementOutbox._ensureOwnerColumn()` 及调用（`CREATE TABLE` 已含 `owner_key`）。
- 失实注释清理：移除“首次使用触发旧数据迁移”（`ChatManager.ts`、`messagePersistence.ts`、`messagePersistenceSupport.ts`、`eventLogReadStore.ts`）与“未注入钩子走旧事件日志路径”（`eventLogStore.ts`）等 kernel-only 改造后已不存在的迁移/回退描述；`kernelRead.ts` 回收站注释去掉“legacy 合并展示”；`kernelFork.ts` 改为 provider unavailable（无旧事件日志回退）；`InboxManager.ts` 注释去掉“运行时列迁移”。保留：`messages.jsonl` 现行投影/事件日志说明、`MessageToEventMigrator`（现行消息→事件转换仍被 `appendEventsForMessage` 使用）、“旧实现”缺陷背景与历史归档记录。
- 验证：定向 9 个测试文件 47 pass / 0 fail（channels 死信门禁、settlement outbox 4 文件、eventLogStoreKernelIntegration、bootstrapYieldRecovery、kernelFork）；app / channels / service tsc 0；lint:env-access ✅；lint:arch 0 错 1 警告（外部）；lint:doc-code ✅。
- 说明：生产代码中仍存在多处面向旧库的运行时 `ALTER TABLE` 补列（AI 模型/供应商、workspace、knowledge、query、execution 等），不在本 9 项计划既定范围内，列为后续候选（逐存储评估、单独提交），本项未扩大改动面。

### 7. ✅ 已完成（2027-01-02）：全量验收与 CI 门禁

执行命令（按仓库当前脚本执行）：
- `node app/node_modules/typescript/bin/tsc --noEmit -p app/tsconfig.json`
- `node app/node_modules/typescript/bin/tsc --noEmit -p client/tsconfig.json`
- 如根配置可用，执行全仓 typecheck / 相关 lint 门禁
- 运行相关测试，优先覆盖本次变更范围；条件允许时运行完整测试集

验收：
- 类型检查无错误；
- 无本次改动引入的测试失败；
- 如存在并行任务导致的既有失败，记录为独立阻塞项，不混入本次提交。

**结果（2027-01-02）**：
- 类型检查：`node app/node_modules/typescript/bin/tsc --noEmit -p app/tsconfig.json` exit 0；`-p client/tsconfig.json` exit 0；根 `bun run typecheck`（check-typecheck-coverage + app + 全包逐包）exit 0；`typecheck:scripts` / `typecheck:root-scripts` exit 0。
- 门禁：`lint:env-access` ✅；`lint:arch` 0 错 1 警告（外部 `modelRoutingGuard.ts`，exit 0）；`lint:infra` exit 0；`lint:doc-code`（53 断言）✅；`docs:check` ✅；`doc-drift config` / `env-registry` ✅；`lint:fix-evidence` exit 0。`lint:evidence-linewidth` 在本轮将 CFG-5 生成物 `env-naming-registry.md` 加入既有 `GENERATED_EXEMPT` 后 exit 0（`604ec6fb74`）；`lint:scripts` 在修复 CFG-5 生成器 3 处格式后 exit 0（`52c9c9c3fb`）——两项均为单独提交，不混入清理项。
- pre-commit 快速棘轮组 17 项：15 项 exit 0；`lint:consts` 失败（外部并发 `ProviderSyncService.ts` 裸字面量 1）；`lint:error-handling:check` 失败（外部并发 `packages/infra/src/utils/aiContract/providerFallback.ts` 2 处静默 catch）。生成物组：`lint:startup-graph` / `lint:kernel` / `lint:architecture-boundaries` / `lint:skills-parity` exit 0；`params:check` 与 `lint:tool-governance` 因外部并发 `packages/tool-runtime/.../bash/powerShellWrapper.ts` / `bashReadOnly.ts` / `BashTool.ts` 抛 `command.trim` TypeError（undefined）失败；`lint:doc-drift` 因外部 `.trae/specs` 断链 1 条失败（`links`）。
- `lint:evidence-views-drift` 仍失败：提交的 `fix-evidence-registry.json` 与生成源（`fix-evidence-log.jsonl` + `archive/evidence-detail.jsonl`）不一致，首个差异为 `SecurityIntegration.ts` vs 生成 `SecurityPermissionView.ts`。归因：此前 CFG 提交 `bfa050f4ad` 手工同步了生成的 registry（旧路径文件已删除），但未同步证据写入点；按“不改历史/证据类文件”约束本轮未改 `.trae/architecture/fix-evidence-registry.json`、log/archive/CHANGELOG，留待证据 owner 更新写入点后重新生成。
- 测试：全量 `bun test`（app，工作树含外部并发暂存 43 项）：**21888 pass / 30 skip / 206 fail / 7 errors**，3787 文件，591.53s。失败分布 99 个文件（205 去重 `(file,test)` 对 + unnamed hook），集中在既有/外部范围（tools/AgentTool swarm、chat 编排循环、http/cost、auth/register、tool schema、MCP 子进程追踪、knowledge FAQ/SourceChunk 源码门禁、memoryDreamKnowledgeSync 等）；**本次清理直接覆盖的 tasks/db（goalMetrics/workItems/taskSchemaIndexes）、tests/channels、cache/config、settlement/eventLogStore/eventLogReadStore、memory 扁平文件、kernelFork 均无失败**。`tests/tasks/cron/CronParser` 全量中 2 例失败但孤立运行 14 pass / 0 fail（环境/外部噪声）。7 errors 为 waitFor 超时、Windows EBUSY 清理、CLI 缺参、evals 源资格线等，与清理无关。
- 结论：#7 完成。除上述已记录的外部并发/既有失配外，类型检查与本次清理相关测试均通过；失败日志见 `.superpowers/sdd/config-env-hardening-20270102/full-test-cleanup7.log`、去重清单 `full-test-failures.txt`、根 typecheck 日志 `root-typecheck-cleanup7.log`（均 gitignored 台账目录）。

### 8. ✅ 已完成（2027-01-02）：运行态验证

执行步骤：
1. 读取 `C:\Users\csdnc\.pyapp\data\runtime-health.json` 获取当前 PID。
2. 停止旧后端进程，执行 `bun run src/main.ts daemon`（工作目录 `app`）。
3. 等待启动完成，确认 health 中的 `pid` / `buildCommit` 指向最新提交。
4. 验证：
   - `GET http://127.0.0.1:18990/health` 返回 200
   - `GET http://127.0.0.1:18990/v1/sessions?lite=true&paginated=1&limit=2` 返回 200
5. 如涉及前端构建产物，同步构建/刷新验证。

**结果（2027-01-02）**：
- 旧后端：读取 `C:\Users\csdnc\.pyapp\data\runtime-health.json` 得到 PID 8676（`bun app/src/main.ts daemon --http-port 18990`，buildCommit `52c9c9c3fb`）；确认命令行后停止该进程，18990 端口已释放（`/health` 不可达）。
- 新后端：在 `app` 目录执行 `bun run src/main.ts daemon`，PID 21364（命令行 `bun run src/main.ts daemon`），约 1s 后 `/health` 200；启动日志“启动完成 (1219ms)”，无启动失败（仅有 OAuth 预连接 ENOTFOUND、SiliconFlow/智谱凭据未配置、Ollama 未连接、BASH_INTERPRETER_GUARD 默认关等既有环境告警）。强制停止旧进程使新进程记录了一次 stale lock / last-abnormal（预期）。
- `runtime-health.json`：`pid=21364`、`buildCommit=60fa406745`（= 重启时 HEAD，`buildCommitSource=git`）、`startedAt=2027-01-02T05:12:22.089Z`、`appVersion=0.4.0`。
- 端点：`GET http://127.0.0.1:18990/health` → **200**（`status:"ok", service:"LocalHTTPService"`）；`GET http://127.0.0.1:18990/v1/sessions?lite=true&paginated=1&limit=2` → **200**（`items[1]`, `total=1`, `limit=2`, `offset=0`）。
- 说明：本次未改前端构建产物，无需前端构建；新 daemon 作为本会话托管后台任务继续运行。后续 #9 仅文档提交，daemon 的 buildCommit 保持 `60fa406745`。

### 9. ✅ 已完成（2027-01-02）：收尾

- 确认 `git status` 干净，分支与 `main`/远端保持同步。
- 记录每个任务的 commit、测试命令与结果。
- 如关联 issue 仍在，追加进展；本文件可逐项勾选完成状态。

**结果（2027-01-02）**：
- **9/9 完成**。旧迁移清理提交清单（按时间，均为显式 pathspec 提交）：
  - `0d6eae7eee` `refactor(tasks): remove legacy task DB migrations`
  - `79152b19e5` `refactor(channels): remove legacy owner_key column migration`
  - `d2782bd79c` `refactor(cache): remove legacy cache and config version migrations`
  - `51eaacff9f` `refactor(memory): remove legacy flat-file migration`
  - `17ded45a7b` `chore(scripts): remove one-shot evidence migration script`
  - `ac99ef469e` `refactor(chat): remove remaining legacy compatibility branches and stale comments`
  - `604ec6fb74` `fix(scripts): exempt generated env naming registry from line-width ratchet`（CFG-5 遗留 CI 门禁修复）
  - `52c9c9c3fb` `style(scripts): format env naming registry generator`（CFG-5 遗留脚本 lint 修复）
  - `60fa406745` `docs(spec): record legacy-migration-cleanup full acceptance (item 7)`
  - `edea50c79d` `docs(spec): record legacy-migration-cleanup runtime verification (item 8)`
  - 本收尾提交（spec/followup/progress 更新，hash 见文末 git log）
- 说明：提交链中另有外部并发提交 `d8b25e335d`（`fix(agent,bash): fix subagent model routing and long-task experience (#2975)`），不属本计划，本会话未生成/未纳入本次提交统计。
- 测试与验证汇总见本文件 #1–#8 的“结果”段：#1 定向 5 pass；#2 `tests/channels` 831 pass；#3 config+cache 270 pass（ConfigMigrationV3 4 pass）；#4 `tests/memory` 630 pass / 1 fail（既有 memoryDreamKnowledgeSync）；#5 `typecheck:scripts`/`typecheck:root-scripts` 0；#6 定向 9 文件 47 pass；#7 app/client/根 typecheck 0，`lint:scripts`/`lint:evidence-linewidth` 修复后 0，全量测试 21888 pass / 30 skip / 206 fail / 7 errors（3787 文件，既有+外部 WIP，清理范围无失败）；#8 运行态 PID 21364、buildCommit `60fa406745`、/health 200、/v1/sessions 200。
- **工作区与分支（不如计划前置条件干净，如实记录）**：收尾时 `git status` 有 17 项，全部为外部并发会话改动（3 staged spec 更新、11 unstaged 修改含外部对本会话已提交测试文件的后续修改、3 untracked）；本会话未触碰/未提交这些文件，本会话所有改动均已提交。分支 `feat/core-skeleton-config-env-20270102` 相对 `origin/feat/core-skeleton-config-env-20270102` **ahead 25**（含外部 `d8b25e335d` 及既有提交）；未 push、未合并 `main`（未获推送/合并授权，且工作区被外部 WIP 占用）。需外部 WIP 落定后由集成方统一复核、提交、推送与合并。
- **Issue**：关联 Issue #2932（旧版本残留与旧链 fallback 清理）背景中已关闭，本轮不追加评论/不重开；本计划无其他新增 issue 操作。
- **遗留独立阻塞（非本计划引入，均已在 #7 记录）**：外部 WIP 使 `lint:consts`（`ProviderSyncService.ts`）、`lint:error-handling:check`（`aiContract/providerFallback.ts`）、`params:check` 与 `lint:tool-governance`（`tool-runtime` PowerShell/Bash `command.trim` undefined）、`lint:doc-drift` links（外部 spec 断链）失败；`lint:evidence-views-drift` 源于此前 CFG 提交 `bfa050f4ad` 手工同步生成 registry 而未同步证据写入点，按“不改历史/证据类文件”约束未处理。生产代码中其他多处旧库运行时 `ALTER TABLE` 补列不在本 9 项范围，列为后续候选。
