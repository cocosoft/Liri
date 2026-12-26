# Liri 会话系统对标 Codex / DSH 十三阶段知识 raw 保留治理方案（Phase 13，2026-12-26）

**Goal:** 清理知识库历史遗留 `knowledge/raw/inbound/auto_ingest/` 积压（实测 13298 文件 / 741MB，当前代码无任何引用），并用按龄保留策略防止再次无界增长；不触碰当前编译器使用的 top-level `raw/` 文件。

**Spec:**
- `KnowledgeCompiler` 仅读取 `knowledge/raw/` 顶层文件；`FileIngestionService` 也只管理顶层 raw；
- `raw/inbound/auto_ingest/2026/{10,11,12}` 为历史遗留目录，全仓（除 dist 产物）无 `auto_ingest` 代码引用；
- 现有 `ArtifactRetention` 负责制品保留并随启动/周期执行，适合接入该类历史目录的年龄清理。

## Tasks
### Task 1：legacy auto_ingest 按龄清理（仅限定目录）
- `ArtifactRetention` 新增：
  - policy `legacyAutoIngestKeepDays = 30`；
  - dirs `knowledgeRaw?: string`（默认 `resolveKnowledgeRawDir()`；测试显式 dirs 未注入则跳过，防误扫生产）；
  - report `knowledgeLegacyAutoIngest: RetentionStats`；
- 递归扫描 `<knowledgeRaw>/inbound/auto_ingest/**`，删除 mtime 早于 cutoff 的普通文件并清理空目录；不触碰 top-level raw、不触碰 `inbound/` 下其他目录、不跟随符号链接；
- 统计 removed files / bytesFreed，记入保留日志；
- 测试：旧 auto_ingest 文件删除、近期文件保留、top-level raw 与 inbound/other 保留、报告统计正确；`legacyAutoIngestKeepDays` 可覆盖。

## Global Constraints
- 仅清理明确遗留目录；不触碰知识库页面/编译产物/当前 raw 原文；
- app 测试 + typecheck + 门禁；提交推送 origin/main 并更新执行记录；之后重启运行 daemon 实际执行清理并验证回收。

## 执行记录
| 任务 | 状态 | 提交 | 验证 |
|---|---|---|---|
| Task 1 legacy auto_ingest 按龄清理 | done | ed5140e8a | artifactRetentionStorage 3 pass；类型检查 + 门禁通过 |
