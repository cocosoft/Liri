# Liri 会话系统对标 Codex / DSH 二十阶段 traces 总量上限方案（Phase 20，2026-12-26）

**Goal:** 为 `traces/*.jsonl` 增加总量上限（默认 1GB），在保留 7 天年龄策略基础上防单日超大 trace 导致目录无界膨胀（实测 7 天 1.7GB，单日峰值 880MB）。

**Spec:**
- 现有 `ArtifactRetention` 仅按 `traceKeepDays=7` 清理超龄 trace；没有总字节预算；
- `pruneFilesByAge` 只按 mtime 删除超龄文件，不处理窗口内总量；
- 参考 BackupManager `maxTotalBytes`：保留最新证据，超预算时优先删除更旧文件（至少保留最新 1 份）。

## Tasks
### Task 1：traces 保留策略增加 maxTotalBytes
- `ArtifactRetentionPolicy` 新增 `traceMaxTotalBytes`（默认 1GB，`1024*1024*1024`）；
- `pruneFilesByAge` 支持可选 `maxTotalBytes`：先按年龄删除，再按 mtime 从新到旧保留至预算，超出部分删除并累计统计；至少保留最新 1 份；
- traces 清理传入该上限；报告/日志保持既有 traces 字段与 mb；
- 测试：构造 3 个窗口内 trace 文件，验证总量上限删除最旧、保留最新、统计正确；年龄清理回归。

## Global Constraints
- 仅作用于 traces 文件（`trace_*.jsonl`）；不改变其他制品保留语义；保留最新 1 份；
- 提交推送 origin/main，更新运行 daemon 并验证实际回收。

## 执行记录
| 任务 | 状态 | 提交 | 验证 |
|---|---|---|---|
| Task 1 traces maxTotalBytes | done | 5dd243de8 | artifactRetentionStorage 27 pass；typecheck + 门禁通过 |
