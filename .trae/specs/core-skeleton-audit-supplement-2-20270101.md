# 核心骨架主动审计补充（第二轮，2027-01-01）

- 来源：用户要求「不要等我提到才处理」后的自驱动广度扫描
- 范围：运行时数据目录/SQLite、重复导出类、skip 测试、被跟踪敏感/本地资料、事件总线/进程监听/定时器/缓存、插件/MCP 边界、部分门禁实况
- 性质：只读审计信号，**不是直接定性**；分类/修复需另立实施任务

---

## 1. 运行时数据与 retention（高优先级发现）

只读查询 `~/.pyapp/data`：

- `app.db`：**398.02MB**，108 张表；Top 表行数：
  - `llm_call_records` 282,672
  - `skill_usage_records` 155,622
  - `task_audit_log` 59,593
  - `kg_edges` 32,069 / `kg_lineage` 30,999
  - `model_usage_logs` 25,986
  - `query_logs` 24,068
  - `file_files` 19,977 / FTS 同量
  - `cost_records` 9,256 / `goal_metrics` 9,217
  - `approval_audit_log` 7,771 / `loop_runs` 5,053 / `usage_records` 4,922
- 数据目录内多份大文件（且无统一清理迹象）：
  - `app.db.bak-*` 多份：约 85.6 / 289.1 / 388.6 / 380.9 / 328.5 / 343.1MB；
  - `backups/app/app-*.db` 3 份各 398MB；
  - `semantic-index/index.jsonl` **768.9MB**；
  - `traces/trace_2027-01-01.jsonl` **622.8MB**；
  - `transcripts/session_my28dbtof392e026fc.jsonl` 37.8MB；
  - `data/logs/app.log*` 多份 10–18MB；`security/security-audit.log*` 多份 10MB；`knowledge/metrics.jsonl` 7.1MB；`otel-traces` 5.2MB；
  - FTS shards：单会话 45.4MB / 19.6MB / 14.8MB 等。
- 静态扫描：26 个显式 `CREATE TABLE` 表名中，18 个未命中直接 `DELETE FROM <table>` 或表级 retention/purge/cleanup 模式（启发式，可能通过通用清理/归档代码处理，需逐项核实）。

> 结论：运行时数据/备份/索引/轨迹存在明显的多 GB 级留存，缺少统一 retention/预算与诊断入口；与日志/可观测/路径方案直接相关。

---

## 2. 重复导出类名（多实现/多轨信号）

生产源码扫描到 **61 个重复 `export class` 名称**（同名多定义，非 re-export）。Top 包括：

- `CommandManager` ×3（app commands / mcp / client canvas）
- `PerformanceAnalyzer` ×3（infra monitoring/performance / infra performance / infra utils/performance）
- `SessionMemoryManager` ×2（app chat / service session memory）
- `ExitHandler` ×2、`UserContextService` ×2、`KeybindingManager` ×2、`ToolManager` ×2、`FileTypeDetector` ×2、`DenialTracker` ×2；
- `ConfigValidator` ×2、`ConfigMerger` ×2（infra/config vs infra/utils/config）；
- `CacheManager` ×2、`MemoryCache` ×2、`PerformanceMonitor` ×2、`PerformanceTimer` ×2（infra performance/utils/cache）；
- `ContextEngine` ×2、`HookExecutor` ×2、`CircuitBreaker` ×2、`UnifiedSearchService` ×2、`StreamingContextScrubber` ×2；
- `Office*` 同名多份（`packages/office` vs `packages/office-doc` 等）；
- `AIScheduleIndex`/`CalendarError`/`CalendarMerger`/`CalendarTool`（office vs office-calendar）。

> 注意：部分同名可能是有意的领域隔离/旧包迁移残留，需逐个分类（保留+命名空间 / 合并 / 删除）；但当前没有“同名导出类必须登记/禁止”的门禁，容易形成第二套语义。

---

## 3. Skip 测试

- `.skip(` 命中 29 行/10 文件（含 skipRegistry 文档/样例）；其中无条件 skip 例：
  - `app/tests/query/CompactionIntegration.test.ts` 7 个 `test.skip`
  - `app/tests/performance/benchmark.test.ts` `describe.skip('OAuth 认证')`
- `.skipIf(` 命中 38 行/17 文件（平台/依赖条件跳过，多为合理条件）。
- `app/tests/gates/skipRegistry.test.ts` 存在登记门禁（S1/S2/S3），但仍允许无条件 skip 被登记而不清理；需确认 7 个 compaction skip 是否长期失效覆盖。

---

## 4. 被跟踪的本地/敏感资料

- `dev_docs` 本地/远端跟踪 **1118 个文件**（与上一轮一致），`.gitignore` 已写 `dev_docs/*` 但仍 tracked；当前工作区有 1118 条未提交 `D dev_docs/...`，磁盘仍有 2885 个文件。
- `output/` tracked 0；`dev_docs/error_repairs` tracked 0（符合预期）。
- 敏感名启发式 18 个 tracked 命中，主要是代码/文档/公钥（如 `app/docs/配置与安全/secrets.md`、`app/trusted-keys/official-plugin-signing.pub.pem`、credentials/secret 相关源代码），未直接发现 `.env`/私钥文件；但 `dev_docs` 已构成公开历史暴露风险，需单独处置。
- 被跟踪 `.jsonl`：`.trae/architecture/archive/evidence-detail.jsonl`、`.trae/architecture/fix-evidence-log.jsonl`（架构证据日志，是否应入库需确认；本轮不判违规）。

---

## 5. 事件总线 / 进程监听 / 定时器 / 缓存 / 插件 / 前端

- 事件总线相关生产代码：288 行/127 文件（`UiEventBus`、`ChannelEventBus`、`SessionLifecycleEventBus`、`InternalEventBus` 等），与既有例外表对应；需区分合理领域桥接 vs 第二事实源。
- `process.on/once`：52 行/26 文件；需检查监听器生命周期（退出/测试隔离）。
- `setInterval`：190 行/169 文件；`lint-unref` 当前通过（`timer-unref-baseline.json` 为空）。
- 缓存类/Map 注册：1016 行/662 文件（宽口径命中，含普通 Map），不能直接判违规；需按缓存 owner/预算清单分类（部分已由 R01-004 警告覆盖）。
- 插件/MCP：`process.env` 17 行/9 文件，spawn/exec 5 行/4 文件（面较小，后续查插件宿主隔离/白名单）；前端 `localStorage/sessionStorage` 100 行/39 文件（需统一 key/隔离/清理策略）。
- 门禁实况（本轮实跑）：
  - `lint-unref.ts`：通过（无顶层未 unref/无新增实例级违规）；
  - `lint-gate-parity.ts`：86 条 CI 门禁，覆盖 85 + 登记豁免 1，缺失 0；
  - `lint-permission-single-source.ts`：通过（扫描 5330 源文件，11 处 allowlist 带理由）；
  - `lint-infra-boundary.ts`：通过（R1–R47 无未登记违规，环成员 0）。

---

## 6. 结论与下一步

- 本轮新增确认的独立问题适合立 Issue：
  1. `dev_docs` 已被跟踪并公开（含历史），缺硬门禁/分支清理/历史处置；
  2. 运行时数据/备份/索引/轨迹多 GB 留存与 SQLite 大表缺统一 retention；
  3. 61 个重复导出类名，缺同名/单一实现门禁；
  4. 无条件 skip 测试（CompactionIntegration 7 条等）仅登记未清理。
- 事件总线/cache/进程监听/前端 storage/插件 MCP 暂作为**下一轮审计候选**，需按模块分类后再决定是否立 Issue，不凭宽口径命中下结论。
- 0.5.0 前建议先解决前三项（数据体积与 dev_docs 是直接运行/公开风险；重复类名先加分类/门禁再清理），skip 测试可作为测试治理项并行处理；具体实施需与会话迭代协调，避免并发改共享基线/session 文件。
