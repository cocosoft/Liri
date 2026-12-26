# Liri 会话系统对标 Codex / DSH 三十一阶段 tools 回归修复（Phase 31，2026-12-26）

**Goal:** 修复 app `tests/tools` 回归（2810 pass / 5 fail / 2 errors）中的测试超时、上下文缺失与测试漂移。

**修复项:**
- `bashPosixOnCmdPreflight`：测试上下文补 `policyContext.autoApproved: true`，让用例真正到达 POSIX-on-cmd 预检（硬拦截照跑）；
- `ptcWrapper`：args 用例起 4 个 Python 子进程（~5s）→ 放宽超时到 20s；
- `worktreeSafety`：5 个用例均起临时 git 仓库（并发下 >5s）→ 放宽超时到 30s；
- `sidecarJobE2E`：永不回推用例 timeoutMs 60 → 500ms，避免满载时 promise 早于 rejects 断言挂载；
- `mediaImplementationUnification`：`client/src/services/mediaService.ts` 已在“清理孤儿前端”提交删除；守卫改为文件存在时生效，保留未来回潮保护。

## 验证
- 5 个目标测试文件：**39 pass / 0 fail**
- 此前 `tests/tools` 全量：2810 pass / 8 skip / 其余为上述 5 项（已全部修复）；2 errors 中媒体测试路径漂移已修复。
