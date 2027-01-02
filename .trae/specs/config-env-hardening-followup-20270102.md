# 配置/环境变量加固后续计划（CFG 收尾 · 2027-01-02）

- 状态：🟡 待续（CFG-0 / CFG-1 / CFG-3 / CFG-6 已完成；CFG-2 长尾与 CFG-4/5 剩余项见下）
- 主 spec：[core-skeleton-hardening-config-env-20270101.md](core-skeleton-hardening-config-env-20270101.md)
- 实施台账：`.superpowers/sdd/config-env-hardening-20270102/progress.md`
- 事实源：`.trae/architecture/env-access-baseline.json`、`scripts/envAccessCore.ts`、`packages/infra/src/config/runtimeConfigRegistry.ts`
- 前置约束：**无正式用户、无需向后兼容**（project_rules §1.3）；每批独立提交、路径限定 `git add <files>`；不开启并行会话。

## 0. 当前快照（2027-01-02，Round 43 后）

| 项 | 值 |
|---|---|
| 注册表 key | 321 个（`RUNTIME_CONFIG_DEFINITIONS`，321 个 envVar，全部标准大写；定义拆分为 `runtimeConfigDefinitions/{index,part1,part2,part3,part4}.ts`） |
| 直接 `process.env` 全量扫描 | 183 处 / 44 文件（全在结构性 allowlist） |
| 非 allowlist 冻结基线 | **0 处 / 0 文件**（CFG-2 完成） |
| allowlist 命中 | 44 文件 |
| `configManager.env` 字面量 key 冻结 | **0 个**（迁移完成；另有 36 个平台 env key 单列 `PLATFORM_ENV_KEYS`） |
| CFG 门禁 | `lint:env-access` ✅、`lint:doc-code` ✅、`lint:arch` 0 错 0 警 |
| 本轮已提交 | `bfa050f4ad`（批 1-3）、`111e77fe44`（hook 格式化）、`aa3563d55a`(批 4)、`e042de4fe2`(批 5)、`6426950aa5`(批 6)、`56a63085ed`(批 7)、`7553e13321`(CFG-4/5 收口)、批 8 提交见 git log |
| CFG 总状态 | ✅ CFG-0–CFG-6 全部完成（2027-01-02）；独立后续计划 `followup-legacy-migration-cleanup` 9 项未开始 |

## 1. CFG-2 剩余长尾（Round 14 后：0 处 / 0 文件——CFG-2 完成）

> 本节以下 Top 30 为 Round 8 历史快照，仅保留追溯；当前冻结基线为空，直接 `process.env` 仅存在于 44 个结构性 allowlist 文件（kernel featureFlags/ports/Performance、constants common/taskLimits、路径/启动入口、凭据与子进程 env 适配器、ink env 适配器等，见 `scripts/envAccessCore.ts#DEFAULT_ENV_ACCESS_ALLOWLIST`）。

> 最新完整清单以 `.trae/architecture/env-access-baseline.json#files` 为准；下方 Top 30 保留为批 8 前的排序参考（acp/client、multiFilePatchWarden、SettlementOutbox、Version、auth-handlers、discoverySidecar、chat-handlers、externalExecutables、login、onboardHelpers、ModelManager 已在本轮处理或转 allowlist）。

### 1.1 按 owner 分布（读取处数）

infra:30, service:12, infrastructure:11, commands:8, tools:8, tool-runtime:8, evals:7, dsh-compat:7, chat:6, query:6, app:5, channels:5, sandbox:5, tool-code:5, hooks:4, tasks:3, acp:2, ai:2, modules:2, agent:2, project:2, tool-base:2, tool-media:2, cli:2, ink:2, plugins:2, skills:2, tool-agent:2, workspace:1, dream:1, kernel:1, knowledge:1, mcp:1, office-mail:1, office:1, subagent:1, tool-browser:1, tool-web:1, tool-workspace:1, workspaces:1

### 1.2 命中数 Top 30（建议按此顺序继续）

| 处数 | owner | 文件 |
|---:|---|---|
| 3 | evals | packages/evals/src/evals/externalExecutables.ts |
| 2 | acp | app/src/acp/client.ts |
| 2 | ai | app/src/ai/models/ModelManager.ts |
| 2 | chat | app/src/chat/multiFilePatchWarden.ts |
| 2 | chat | app/src/chat/yield/SettlementOutbox.ts |
| 2 | commands | app/src/commands/builtin/onboard/onboardHelpers.ts |
| 2 | commands | app/src/commands/builtin/version/Version.ts |
| 2 | commands | app/src/commands/login/login.ts |
| 2 | infrastructure | app/src/infrastructure/http/a2a/discoverySidecar.ts |
| 2 | infrastructure | app/src/infrastructure/http/handlers/auth-handlers.ts |
| 2 | infrastructure | app/src/infrastructure/http/handlers/chat-handlers.ts |
| 2 | app | app/src/mainLaunchModes.ts |
| 2 | app | app/src/mainRepl.ts |
| 2 | modules | app/src/modules/startupSurfaceProbe.ts |
| 2 | tools | app/src/tools/packs/evalsMcpBridge.ts |
| 2 | tools | app/src/tools/packs/mailCalendarMcpBridge.ts |
| 2 | tools | app/src/tools/packs/mcpServerPath.ts |
| 2 | tools | app/src/tools/packs/notebookMcpBridge.ts |
| 2 | agent | packages/agent/src/agent/cli-runner/index.ts |
| 2 | channels | packages/channels/src/channels/secrets/SecretContract.ts |
| 2 | dsh-compat | packages/dsh-compat/src/dsh-compat/dshCli.ts |
| 2 | infra | packages/infra/src/media/doc/officeRenderAdapter.ts |
| 2 | infra | packages/infra/src/media/doc/officeWordComAdapter.ts |
| 2 | infra | packages/infra/src/runtimeHost/ExitRecorder.ts |
| 2 | project | packages/project/src/project/ProjectHistoryStore.ts |
| 2 | query | packages/query/src/query/featureGate.ts |
| 2 | query | packages/query/src/query/loop-config.ts |
| 2 | service | packages/service/src/services/voice/voiceKeyterms.ts |
| 2 | service | packages/service/src/voice/VoiceSession.ts |
| 2 | tool-base | packages/tool-base/src/tool-base/utils/ToolUtils.ts |

完整 132 文件清单以 `.trae/architecture/env-access-baseline.json#files` 为准（含 inventory.category/owner）。

### 1.3 迁移策略（按形态分批）

1. **默认 env 注入参数**（`env = process.env` / `options?.env ?? process.env`）：app 用 `configManager.envSnapshot()`，infra utils 用 `readUtilEnvSnapshot()`，packages 用 `@openliri/infra/utils/envAccess`（kernel 不允许依赖 infra config，走 allowlist）。
2. **固定 key 读取**：先登记 `RUNTIME_CONFIG_DEFINITIONS`（owner/type/default/envVar/secret/hotReload），改用 `getRuntimeConfig`；凭据一律 `secret: true`，禁止进入普通快照。
3. **动态 key / 整表扫描**：`configManager.env(name)` / `configManager.envSnapshot()`（app、channels、mcp、service 可依赖 infra config）；infra 低层用 `readUtilEnv` / `readUtilEnvSnapshot`。
4. **结构性边界**（子进程 env 透传、插件宿主隔离、运行时/沙箱探测、kernel 最底层配置、路径核心）：评估后加入 `DEFAULT_ENV_ACCESS_ALLOWLIST`（必须带 reason），不要为凑数字硬塞注册表。
5. **旧 env 覆盖 / 旧开关**：按 CFG-3 直接删除（如已删 `LIRI_USE_LEGACY_MODULE_SYSTEM`），同步测试与文档。

### 1.4 注意事项（踩坑记录）

- **Windows 下 env 名大小写不敏感**：`process.env.PATH` 可读，但 `Object.entries(process.env)` 枚举出的键是 `Path`；`envSnapshot` 是普通对象，`snapshot['PATH']` ⇒ `undefined`（本轮已修复 MCP `buildSafeEnv` 回归）。需要大小写不敏感语义时用 `configManager.env(name)` / `readUtilEnv(name)`；用快照时按枚举出的原始 key 取值。
- **allowlist 放宽要克制**：allowlist 只允许结构性边界；迁移后必须以 `--update --reason` 下调基线，禁止无理由刷新。
- **提交钩子**：pre-commit 会运行 `bun run lint --fix`（全仓 ESLint --fix），可能在工作区产生额外格式化改动；应单独提交或确认无遗漏。提交前还会跑 `lint:fn-size` 等棘轮，超限时只能缩小实现或按规则下调基线。

## 2. CFG-1 / CFG-6：`configManager.env` 存量 0 个字面量 key（迁移完成）

- 现状：`configManager.env` 字面量 key 迁移完成（**0 个**）；全部 318 个已登记注册表 key（`RUNTIME_CONFIG_DEFINITIONS`），定义位于 `runtimeConfigDefinitions/part1–part4.ts`；直接 `process.env` 仅剩 44 个结构性 allowlist 文件（183 处，基线 0/0），平台 env 36 key 单列 `PLATFORM_ENV_KEYS`。迁移过程中同步修正 3 处 `??` 回退链为 `||`、1 处 `!== undefined`→`!== ''`、1 处空串还原 `undefined`，并修复 `recordingRemoteEnv` 测试的旧 mock。新增未登记字面量 key 仍被门禁阻断。
- 结构注意：注册表定义已按 R04-001 拆为 `packages/infra/src/config/runtimeConfigDefinitions/` 三个分片 + 索引；新增 key 用脚本插入分片（或尾部）即可，勿把定义写回 `runtimeConfigRegistry.ts`（保持其 accessor/较薄体量）。
- 计划：
  1. 按 owner 分组统计（先跑 `bun run lint:env-access` 查看 `configManagerEnvKeys`），优先迁业务配置（AI/模型/通道/任务），凭据类进 registry `secret: true`；
  2. 每批登记 key → 替换调用点 → 跑对应测试 → `lint:env-access` → 用 `--update --reason` 减少基线 key；
  3. 目标：335 → 0（结构性动态名除外），并在 CFG-6 加“基线 key 只减不增”的更严门禁（当前已阻断新增）。

## 3. CFG-4 层/边界收口（✅ 2027-01-02 完成）

已完成（本轮）：
- 新增 `packages/infra/src/config/configOwnership.ts`（`CONFIG_FILE_OWNERS` / `getConfigFileOwner` / `getConfigOwnershipSnapshot` / `getRuntimeConfigKeyOwner`），从 `@openliri/infra/config` 导出；每类配置文件登记 owner/location/role（config-source / cli-diagnostic / domain-local / capability-snapshot）；诊断可查询 runtime key owner。
- `app/tests/config/configOwnership.test.ts`：元数据完整性、environmentProfile=capability-snapshot、workspace-config=domain-local、key owner 查询、**RuntimeConfigSnapshot 只能由 ConfigManager 写入**（单一来源源码守卫）。
- `environmentProfile.ts` 头部明确“非配置快照（capability-snapshot）”；`LiriConfigManager` 现状确认不读 env/configManager（domain-local）。

待续：
1. ✅ 已决策（2027-01-02，Round 36）：`ConfigLayersService` 冻结为 **CLI `config dump/explain/reload` 只读解析/诊断能力**——只读出 ConfigManager 5 源并合并/校验，不写回 ConfigManager / RuntimeConfigSnapshot，不是运行时配置源；运行时配置唯一源 = ConfigManager（sync sources + env + registry）。YAML layers 变更需显式落到 ConfigManager 源文件才生效。`configOwnership` 中 `config-layers` 角色改为 `cli-diagnostic`。
2. ✅ 已决策（2027-01-02，Round 36）：`UnifiedConfigManager.resolveLayersConfig` 保留为 CLI 只读入口（唯一消费方 `app/src/cli/handlers/configHandler.ts`），托管其余 ConfigLoader/HotReloader/VersionController 编排；新增 `app/tests/config/configLayersBoundary.test.ts` 守卫：调用方仅 CLI、ConfigManager 不依赖 layers、layers 服务不调用 ConfigManager 写 API/不写快照。
3. ✅ 已完成（2027-01-02，Round 38）：新增 `app/tests/config/yamlReadBoundary.test.ts`（3 例）——生产 `js-yaml` 解析面登记表（13 文件，owner/reason）与源码使用者集合必须完全一致，owner 限定允许域（ai/config、ai/capabilities、infra/config、infra/config-layers、knowledge），新增 YAML 解析面必须显式登记；盘点确认 config 层只读解析面与 domain 配置/数据 YAML（knowledge、capability、AI model）归属清晰。
4. ✅ 已完成（2027-01-02，Round 35）：新增 `app/tests/config/runtimeConfigSnapshot.test.ts`（4 例），固定“同值同 hash、源变更 sourceFingerprint 变化、运行时值变 fingerprint 变化、revision 递增、ConfigManager.saveGlobalConfig/mutateConfigFile 写入后快照元信息同步更新”。
5. ✅ 已完成（2027-01-02，Round 37）：新增只读端点 `GET /v1/diagnostics/config-ownership`（`handleConfigOwnershipSnapshot`），返回 `{ generatedAt, files, runtimeKeys }` ownership 元数据（无配置值/凭据值）；契约测试见 `app/tests/http/configOwnershipDiagnostics.contract.test.ts`，路由分发测试已增补，`endpoint-inventory.md` 已重新生成。`app/src/runtime/diagnostics.ts` 诊断包仍保持“只收集 9 项，禁止扩展”，未改动。

## 4. CFG-5 环境变量命名与文档（✅ 2027-01-02 完成）

已完成（本轮）：
- `project_rules.md §1.4` 增加“环境变量命名与读取规范（CFG-5）”：命名归属（LIRI_* / FEATURE_* / SECURITY_* / LOG_* / CHANNEL_* / A2A_* / OTEL_* / PROVIDER_<NAME>_*，供应商标准凭据名为生态例外）、存量遗留（PYAPP_* / Liri_* 只减不增）、读取入口（registry / getRuntimeConfig / configManager.env(Snapshot) / readUtilEnv(Snapshot) / allowlist）、新 key 门禁、路径类 env 走 environment resolver；`lint:doc-code` 通过。

待续：
1. ✅ 已完成（2027-01-02，Round 40）：新增 `scripts/gen-env-naming-registry.ts`（生成 / `--check`）并生成 `.trae/architecture/env-naming-registry.md`（当前 321 key：逻辑 key / envVar / owner / type / default / secret / legacy；汇总 envVar 321、secret 37、legacy 0）；新增 `app/tests/config/envNamingRegistryDoc.test.ts` 校验文档与注册表一致；`project_rules §1.4` 已引用。
2. ✅ 已完成（2027-01-02，Round 39–42）：注册表层遗留 env 名清零（`Liri_*`/`PYAPP_*`/`PY_APP_*` 28 个改名/去重）；核心直读旧名 22 个 + hooks env 注入 + ConfigLayers `LIRI_LAYERS_*` 全部改标准名；生产代码功能性遗留 env 名 = 0；同步代码/测试/`project_rules §1.4` 与 `envNamingRegistry.test.ts` 守卫。
   - 进展（2027-01-02，Round 39）：注册表层遗留 env 名已清零——`Liri_*` 21 个 → `LIRI_*`；`PYAPP_*` 6 个 / `PY_APP_*` 1 个 → `LIRI_*`；重复别名 `plugins.dir`/`analytics.telemetryDisabled` 删除并入 `plugins.overrideDir`/`telemetry.disabled`；注册表 318 → 316 envVar；新增 `envNamingRegistry.test.ts` 守卫。
   - 进展（2027-01-02，Round 40）：env 命名登记表 `.trae/architecture/env-naming-registry.md` + 生成器 + 一致性测试完成。
   - 进展（2027-01-02，Round 41）：Performance 5 个动态键登记注册表（316 → **321** envVar），`PerformanceConfig` 全走 `getRuntimeConfig`；22 个核心直读旧名改 `LIRI_*`（`LIRI_CACHE_DIR`/`STREAM_JSON`/`TELEMETRY_LEVEL`/`PROFILE_QUERY`/`WRITE_SAFE_ROOT`/`SLO_VERSION`/`LIRI_BRIDGE_*` 11/`LIRI_SIMPLE_MODE`/`LIRI_GIT_BIN`/`LIRI_TAR_BIN`/`LIRI_DOCKER_BIN`）；logout 移除 2 个旧 token env 删除；修复 `sameNameConstsB2` 2 个过期断言。
   - 进展（2027-01-02，Round 42）：hooks env 注入改 `LIRI_HOME`/`LIRI_SESSION_ID`/`LIRI_PLATFORM`/`LIRI_SKILL_ROOT`/`LIRI_PLUGIN_<key>`；ConfigLayers（CLI 只读）`parseEnvLayer` 默认前缀 `PYAPP_`→`LIRI_LAYERS_`、profile 选择 `PYAPP_PROFILE`→`LIRI_LAYERS_PROFILE`（tests/注释同步）；生产代码功能性遗留 env 名清零（剩余仅历史注释/代码常量/`PYAPP_PROJECT_DIR` 门禁）。**剩余**：部署/路径文档同步、doc-code 默认值/registry 断言扩展。
3. ✅ 已完成（2027-01-02，Round 43）：`app/docs/配置与安全/configuration.md` 新增“路径与运行目录”（`LIRI_HOME` / `LIRI_DATA_DIR` / `LIRI_PROJECT_DIR` 优先级与 resolver；`OUTPUT_DIR` / `DOWNLOADS_DIR` 由 `main.ts` 注入供子进程继承、源码用 resolver）；`app/.env.example` 增加路径 env 注释示例。
4. ✅ 已完成（2027-01-02，Round 43）：`lint:doc-code` 断言 45→53（4 个 part 禁止旧前缀 envVar + 4 个 registry 默认值 ↔ 登记表行）；`doc-drift` 新增 `env-registry` 子项并将生成登记表与 `RUNTIME_CONFIG_DEFINITIONS` 全量比对。

## 5. 后续计划：旧迁移清理（来源 `.trae/specs/followup-legacy-migration-cleanup-20270102.md`）

排查结论（2027-01-02，按当前代码）：该计划 9 项按顺序执行；**9/9 完成**（#1–#8 已清理/验收/运行态验证通过，收尾见原计划文件）：

| # | 任务 | 现状证据 |
|---|---|---|
| 1 | 任务数据库旧列迁移清理 | `app/src/tasks/db/GoalMetricsService.ts:160,178`（`_migrateSchema`）、`app/src/tasks/db/SqliteTaskStore.ts:55,60`（`migrateSchema`） |
| 2 | ChannelRegistry 旧 `owner_key` 列迁移 | `packages/channels/src/channels/registry/ChannelRegistry.ts:284,334`（`migrateOwnerKeyColumn`） |
| 3 | CacheSystem 旧缓存格式迁移 | `packages/infra/src/cache/CacheSystem.ts:217,281,589`（`migrateCache`/`migrateVersion`）；`packages/infra/src/config/types.ts:352,528`（`migrationVersion`） |
| 4 | MemoryStore 旧扁平文件迁移 | ✅ 已删除 `migrateFlatFiles` 及调用（`MemoryStore.ts`）；保留 `global/`、`sessions/` 目录创建 |
| 5 | 删除一次性证据迁移脚本 | ✅ 已删除 `scripts/migrate-evidence-to-jsonl.ts`；更新 `gen-evidence-views.ts` 报错文案与 `evidenceStore.ts` 使用者注释；scripts 类型检查通过 |
| 6 | 旧兼容注释与残留引用 | ✅ 删除 inbox_reply_deadletter 与 SettlementOutbox 的 owner_key ALTER 旧库补列；清理 kernel-only 后失实的迁移/回退注释；9 个测试文件 47 pass；app/channels/service tsc 0 |
| 7 | 全量验收与 CI 门禁 | ✅ 2027-01-02 完成：app/client/根级 typecheck 0；env-access/arch/infra/doc-code/fix-evidence 通过；全量测试 21888 pass / 206 fail（既有+外部 WIP，清理范围无失败）；遗留外部门禁与 evidence 写入点失配已记录 |
| 8 | 运行态验证 | ✅ 2027-01-02 完成：停止旧 daemon（PID 8676），`app` 下重启（PID 21364，buildCommit 60fa406745=HEAD）；/health 200、/v1/sessions?lite=true&paginated=1&limit=2 200 |
| 9 | 收尾（clean tree / commit 记录 / issue 更新） | ✅ 2027-01-02 完成：9/9 提交清单与验证已记录；工作区不干净为外部并发 WIP（17 项），本会话改动全部已提交；分支 ahead 25 未 push/未合并 main；Issue #2932 已关闭未重开 |
| 进展 | #1 任务数据库旧列迁移 | ✅ 2027-01-02 完成：删除 GoalMetricsService/SqliteTaskStore 旧库迁移方法与 work_items 回收；索引移入 schema；测试 5 pass / app tsc 0；提交见 `refactor(tasks): remove legacy task DB migrations` |
| 进展 | #2 ChannelRegistry owner_key 列迁移 | ✅ 2027-01-02 完成：删除 migrateOwnerKeyColumn 及调用（建表已含 owner_key）；tests/channels 831 pass / app+channels tsc 0；提交见 `refactor(channels): remove legacy owner_key column migration` |
| 进展 | #3 CacheSystem 旧缓存/配置版本迁移 | ✅ 2027-01-02 完成：删除 migrateCache/migrateVersion/MIN_MIGRATABLE_VERSION；loadCacheFromDisk 版本不匹配直接空缓存；删除 InternalState.migrationVersion 与测试种子；270 pass / app+infra tsc 0；提交见 `refactor(cache): remove legacy cache and config version migrations` |
| 进展 | #4 MemoryStore 旧扁平文件迁移 | ✅ 2027-01-02 完成：删除私有方法 migrateFlatFiles 与 ensureMemoryDirExists 调用；memory 测试 630 pass / 1 fail（既有 memoryDreamKnowledgeSync 旧水位）/ app+infra tsc 0；提交见 `refactor(memory): remove legacy flat-file migration` |
| 进展 | #5 一次性证据迁移脚本 | ✅ 2027-01-02 完成：删除 migrate-evidence-to-jsonl.ts；更新 gen-evidence-views 报错与 evidenceStore 注释；typecheck:scripts / root-scripts exit 0；evidence 漂移与行宽门禁失败为既有/CFG-5 超宽登记表（留 #7） |
| 进展 | #6 旧兼容注释与残留引用 | ✅ 2027-01-02 完成：删除 inbox_reply_deadletter、SettlementOutbox 的旧库 owner_key 补列并更新测试；清理 ChatManager/messagePersistence/eventLogStore/eventLogReadStore/kernelRead/kernelFork/InboxManager 失实注释；47 pass / tsc 0 |
| 进展 | #7 全量验收与 CI 门禁 | ✅ 2027-01-02 完成：app/client tsc 0、根 typecheck 0；lint:scripts 修复后 0、evidence-linewidth 豁免生成物后 0；全量测试 21888 pass / 206 fail（3787 文件，既有+外部 WIP，清理范围无失败）；consts/error-handling/params/tool-governance/doc-drift 为外部 WIP，evidence-views-drift 为此前 CFG 手工改 registry 未改写入点 |
| 进展 | #8 运行态验证 | ✅ 2027-01-02 完成：停止旧 daemon PID 8676，从 app 执行 `bun run src/main.ts daemon` 得 PID 21364、buildCommit=60fa406745（=HEAD）、/health 200、/v1/sessions 200 |
| 进展 | #9 收尾 | ✅ 2027-01-02 完成：记录全部提交/测试/运行态结果；工作区 17 项外部并发改动未触碰、未提交；分支 ahead 25 未 push/未合并；Issue #2932 已关闭；外部 WIP 与 evidence 失配列遗留阻塞 |

执行要求沿用原计划：每项独立提交、path-limited；删除前 `git grep` 引用；保留当前能力迁移（`LlamaCppServerManager.migrateModels`、`notebook-store.migrateSnapshotKey`、`SessionFormatV2Migration`/`kernelFormatMigration*`）；每项后跑相关测试与 `tsc`；涉及后端运行时改动才做运行态验证（health / sessions 两个 GET）。

## 6. 建议执行顺序（顺序执行，不并行）

1. ✅ **CFG-2**：完成（冻结基线 0/0；直接读取 181 处 / 44 个结构性 allowlist 文件）。
2. ✅ **CFG-1/6 335 key**：完成（字面量 key 335→0；注册表 321 envVar；平台 env 36 单列）。
3. ✅ **CFG-4**：完成（决策：YAML layers 冻结为 CLI 只读诊断能力、不写回 ConfigManager；YAML 解析面登记守卫；诊断端点 `/v1/diagnostics/config-ownership`；快照测试）。
4. ✅ **CFG-5**：完成（命名登记表 + legacy 清零 + 部署/路径文档 + doc-code/doc-drift 断言扩展）。
5. ✅ **旧迁移清理 1→5、6、7→9**（独立计划 `.trae/specs/followup-legacy-migration-cleanup-20270102.md`，**9/9 完成**，逐项提交；遗留外部 WIP 与 evidence 写入点失配见计划 #7/#9）。

## 7. 验收命令（每批必跑）

```bash
cd app
bun run lint:env-access
bun test <相关测试文件>
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
bunx --cwd ../packages/infra tsc --noEmit
bun run lint:arch
bun run lint:doc-code
```

说明：`tests/ai` 存在既有失败（`balanceRecurringWarn` LIRI_HOME 断言、`providerManagerOwnerScope` SQL 条数断言），`tests/tools/toolNameLists` 存在既有 `COMPACTABLE_TOOL_NAMES` 清单失败，均与本加固无关，修复前按“既有失败”记录、不要混入本计划提交。
