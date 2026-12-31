# 会话运行时可靠性与 Windows 写隔离修复方案（Issue + Implementation Plan）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 消除 `session_myay243za3d8441186` 中暴露出的“工具大面积失败 → Agent loop 熔断/空回复、daemon 重启中断、前端 attach 更新深度异常”链路，并把会话稳定性指标从仅覆盖流生命周期扩展到沙箱完整性、工具失败与恢复中断。

**Architecture:** 继续使用现有 Windows 完整性 journal / 沙箱探针 / CoreAPI SPI / MetricsService 单一事实源，不引入第二套沙箱或指标系统。修复分为四条独立但可组合的链路：① 会话/工作树作用域的完整性巡检与修复；② linked worktree gitdir 与临时目录的授权收敛；③ 恢复事务与孤儿 Low 标签自愈；④ 运行时失败分型、指标与前端 attach 回放批处理。

**Tech Stack:** TypeScript (Bun), Windows `icacls` / `win-sandbox-run.exe` (Low IL + Job Object), Zustand + React 19, Vitest / bun:test / Playwright, `MetricsService` / OTel。

**Issue:** [#2785](https://github.com/cocosoft/Liri/issues/2785)
**Status:** ✅ 已实施（自动化验收 264/264 后端 + 21/21 前端，typecheck 通过；独立审查 Critical/Important 已整改；运行态 Low 已修复；遗留项见 `.trae/specs/session-runtime-reliability-remediation-20261231-acceptance.md`）

**Spec / 取证来源：** `.trae/specs/session-stability-hardening-20261231.md`、`.trae/specs/session-stability-hardening-20261231-acceptance.md`、本文档 §0（会话 `session_myay243za3d8441186` 事件/日志取证）。并行已在进行中的关联方案（实施前需先整合）：`.trae/specs/auto-disconnect-daemon-restart-rca-20261231.md`（daemon 重启）、`.trae/specs/stream-interruption-recovery-20261231.md`（attach 协议/续传）。

## 0. Issue 摘要（可提交到 Issue 系统）

**标题：** Windows 写隔离完整性标签恢复失败/泄漏 + linked worktree gitdir 授权缺口，导致会话工具大面积报错并触发 Agent loop 熔断

**现象（2026-12-31，`session_myay243za3d8441186`）：**

- 732 条 `tool/result` 中 91 条失败（12.4%）；其中 `integrity-low` 37 条（bash 32 / powershell 5）、`command-error` 26 条、`timeout-validation` 8 条、`not-found` 6 条。
- 12 个 turn 中仅 3 个正常完成；2 个 `circuit_breaker`、3 个 synthetic `interrupted`、2 个 `todo_unfinished`、1 个 `read_reexplore`。
- 15 次 `bash: sandbox_init_denied`：`完整性标签自检未通过（...\.agents\worktrees\fix-architecture-p0: 完整性标签为 Low）`。
- 16:47:43 `windows-revoke-wo-failed`（`icacls` 对 `...\AppData\Local\Temp` 超时 120s）；16:47:52 `windows-revoke-failed`（`...\fix-architecture-p0\app\package.json` 恢复 Medium 失败，`actual=Low`、`fallbackActual=Low`、`拒绝访问`）；16:47:59 启动清理仍无法恢复该文件。
- 16:49:37 PowerShell `git fetch` 报 `cannot open '.../.git/worktrees/fix-architecture-p0/FETCH_HEAD': Permission denied`。
- 14:38:45 聊天 SSE 断开（宽限期 30s）后 8 秒，前端上报 2 次 `stores:chat:message / action=attachStream / Maximum update depth exceeded`。
- 当前 `sessionStability` 指标全为 0/空（`abortByReason:{}`、`attachRecoveredTotal:0`、`activeSpansStale:0`），因为上述故障发生在工具/沙箱/恢复/前端回放层，且进程重启会重置进程内指标。

**根因：**

1. `bin/win-sandbox-run.exe` 与 `pwsh`/`bash` 工具拆分无关：两者仍共用 Windows 写隔离层；worktree 曾缺 helper（已由 `2c59ac5ad` 修复回退），但完整性标签泄漏与恢复失败仍未闭环。
2. `icacls` 授权/恢复粒度过大（一次命令覆盖 `.git`/`node_modules`/源码/共享 Temp 等大量路径），恢复可超时；失败/超时后 Low 标签残留，后续命令被 `failClosed=true` 拒绝。
3. linked worktree 的 `.git` 是文件指针，真实 gitdir 在 `<main>/.git/worktrees/<name>`；现有 git 写目标推导只覆盖主 `.git` 目录，未覆盖该 worktree gitdir，Low IL 下 `git fetch` 写 `FETCH_HEAD` 被拒。
4. `/v1/sandbox/integrity` 只检查控制面路径与主仓 `projectRoot`，未检查会话实际 `cwd`/worktree 子孙，导致接口返回 `ok:true, low:[]` 但会话持续被拒绝。
5. 工具失败被计入 Agent loop 连续无效轮次，环境阻塞（Low 标签/沙箱）与模型参数错误混在一起，触发 `circuit_breaker` 并留下空回复。
6. daemon 在活跃 turn 期间被重启/终止，新进程 crashRecovery 将未闭合 turn 合成 `canceled/interrupted`；进程内稳定性指标重启丢失。
7. 前端 `attachStreamImpl` 回放时逐 chunk 同步 `set({messages})`，与 React 订阅更新叠加触发 `Maximum update depth exceeded`。

**已落地/并行中的前置修复（实施本方案前先确认基线）：**

- `2c59ac5ad`：linked worktree 缺本地 helper 时回退主工作树 `bin/win-sandbox-run.exe`（已含回归测试）。
- `16f96f3d3`（#2776）：`cwd` 显式 Low 的 worktree 根允许自愈；尚未覆盖孤儿文件/恢复事务/API 作用域。
- `7011663ea`（#2781）：动态 shell timeout 宿主上限描述与参数期 fail-fast 校验；本方案只需补验收断言，不重复实现。
- 并行中的 `.trae/specs/auto-disconnect-daemon-restart-rca-20261231.md`（#2784）与 `.trae/specs/stream-interruption-recovery-20261231.md`（#2782/#2783）：本方案的 Task 4/6 需与它们整合，避免重复改动 `mainRuntimeGuard.ts`/`CrashRecoveryManager.ts`/`chat-handlers.ts`。

## Global Constraints

- 遵守 CS01–CS08：不新增重复沙箱/指标系统；生产代码不写 Mock；状态/类型判定不得用字符串匹配；根因修复优先；新增/修改必须有自动化测试。
- Windows 标签操作继续走 `IcaclsRunner` 注入（测试不真实改 ACL）；生产 fail-closed 不可放松，任何“跳过授权”的分支必须保持现有安全边界。
- Windows 专属行为（icacls/完整性标签/worktree gitdir）必须有平台门控；跨平台单测在 Linux CI 也必须通过（路径用 `join()`/`resolve()` 生成）。
- 不修改用户会话数据/不清理用户工作区；修复 API 只允许修复已授权作用域（`projectRoot` / 会话 `cwd` 的 Low 标签），不修改祖先或任意用户目录。
- 单个任务独立可测、独立提交；提交前跑对应测试 + typecheck；不提交并行任务未跟踪/未暂存文件。
- 所有新增常量/失败类型遵循现有架构：常量进 `@openliri/infra/constants`；失败类型进既有 `ToolFailureKind` 联合，不另建平行枚举。

## Review Focus

1. **linked worktree 会话 cwd 与 `<main>/.git/worktrees/<name>` 写入**：`git -C <worktree> fetch` 必须在 Low IL 下能写 `FETCH_HEAD`，且不把整个用户 Temp 根目录递归降为 Low。
2. **revoke 超时/拒绝访问后的恢复事务**：`icacls` 超时或 `Access is denied` 后不得把 Low 标签留在文件/目录上；失败条目必须保留并可在下一次启动/修复接口中恢复到 Medium。
3. **daemon 在活跃 turn 中被终止/重启**：新进程必须给出可归因的终止原因，不能产生无原因的空回复；恢复合成中断必须进入指标与验收证据。
4. **前端 attach 回放在高频 chunk 下不得触发 React `Maximum update depth exceeded`**：刷新/SSE 断开后回放 100+ chunk 仍完成正文且无 `attachStream` 前端错误上报。
5. **完整性巡检/修复不得对 worktree 假绿**：`/v1/sandbox/integrity?cwd=<worktree>` 必须能发现 `app/package.json` 等 Low 残留，并只在显式 include/授权下修复。

---

## File Structure

| 文件 | 责任 | 变更 |
|---|---|---|
| `packages/tool-runtime/src/tool-runtime/bash/windowsIntegrityScan.ts` | 会话/worktree 根与子路径扫描 | 新增 linked worktree gitdir 解析与会话作用域根收集 |
| `packages/tool-runtime/src/tool-runtime/bash/bashWindowsSandbox.ts` | grant/revoke、完整性巡检/自愈 | 会话作用域检查、恢复事务/孤儿 Low 自愈、临时目录收敛 |
| `packages/tool-runtime/src/tool-runtime/bash/bashLandlockExec.ts` | git 写目标推导与授予目标收集 | linked worktree gitdir + commonGitDir 覆盖 |
| `packages/tool-runtime/src/tool-runtime/shell/windowsShellSandbox.ts` | shell 沙箱临时环境 | 专用沙箱 Temp 子目录并注入 TEMP/TMP |
| `app/src/entrypoints/spiWiringSandbox.ts` | sandbox SPI 端口 | 传递 `sessionCwd`/修复选项 |
| `app/src/infrastructure/http/handlers/sandbox-handlers.ts` | 完整性 API | GET/POST 支持 `cwd` 与显式修复 |
| `app/src/cli/handlers/diagnoseHandler.ts` | 诊断命令 | 暴露会话 cwd 巡检/修复参数 |
| `packages/infra/src/utils/toolContract/ToolResult.ts` | 工具失败分类 | 新增 `sandbox_integrity_blocked` |
| `packages/tool-runtime/src/tool-runtime/bash/bashLandlockExec.ts` / `PowerShellTool/powershellWindowsSandbox.ts` | 违规归因 | 完整性拒绝输出结构化 failureKind |
| `packages/infra/src/monitoring/metrics/SessionStabilityMetrics.ts` | 稳定性指标快照 | 新增工具/沙箱/熔断/合成中断指标与进程启动时间 |
| `app/src/chat/services/ToolExecutionService.ts` | 工具调用结束观测 | 记录工具失败指标 |
| `packages/query/src/query/ReActLoop.ts` | Agent loop 分型/熔断 | 环境阻塞与模型错误分流；记录熔断指标 |
| `packages/service/src/session/storage/EventLogRepair.ts` / `kernel/SessionRecovery.ts` | 崩溃恢复 closer 应用 | 记录 synthetic interrupt 指标 |
| `client/src/stores/chat/streaming/replayUpdateBatcher.ts` | 前端 attach 回放批处理 | 新增批处理器 |
| `client/src/stores/chat/chat-message-actions.ts` | attach 实现 | 回放 chunk 批处理 + 终态前 flush |
| `app/tests/tools/bashWindowsSandbox.test.ts` / `worktreeGitSandboxTargets.test.ts` | 沙箱/授权回归 | 新增失败用例 |
| `app/tests/session/stability/stability-metrics.test.ts` | 指标回归 | 新字段/计数断言 |
| `app/tests/query/environmentBlockedTermination.test.ts` | Agent loop 分型回归 | 环境阻塞不误熔断 |
| `client/src/stores/chat/__tests__/attachStream.test.ts` | attach 回归 | 高频回放批处理/错误/取消 |
| `client/e2e/session-stability.spec.ts` | 真机 E2E | `[BURST]` 高频回放断言 |

---

### Task 1: 会话/worktree 作用域的完整性巡检与修复

**Files:**
- Modify: `packages/tool-runtime/src/tool-runtime/bash/windowsIntegrityScan.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/bash/bashWindowsSandbox.ts:1561-1695`（`inspectWindowsIntegrityPosture` / `healWindowsIntegrityPosture`）
- Modify: `app/src/entrypoints/spiWiringSandbox.ts:120-140`
- Modify: `app/src/infrastructure/http/handlers/sandbox-handlers.ts:61-145`
- Modify: `app/src/cli/handlers/diagnoseHandler.ts:275-340`
- Test: `app/tests/tools/bashWindowsSandbox.test.ts`

**Interfaces:**
- Produces:
  - `export function resolveLinkedWorktreeGitDir(cwd: string): string | null`（`windowsIntegrityScan.ts`）
  - `export function collectSessionIntegrityRoots(input: { projectRoot: string; sessionCwd?: string }): string[]`（返回去重后的 projectRoot、sessionCwd、linked worktree gitdir）
  - `inspectWindowsIntegrityPosture(deps: { ..., sessionCwd?: string }): Promise<WindowsIntegrityPosture>`
  - `healWindowsIntegrityPosture(deps: { ..., sessionCwd?: string; includeProjectRoot?: boolean }): Promise<WindowsIntegrityHealResult>`
  - `GET /v1/sandbox/integrity?cwd=<encoded>&scan=1`；`POST /v1/sandbox/integrity/repair` body `{ includeProjectRoot?: boolean; cwd?: string }`
- Consumes: `resolveProjectRoot()` / `resolveDataDir()` / `IcaclsRunner`（既有）。

- [ ] **Step 1: 写失败测试（`bashWindowsSandbox.test.ts`）**
  - 临时目录构造 `main/`（含 `.git/worktrees/wt` 与 `commondir`）、`worktree/`（`.git` 文件 `gitdir: ...`）、`worktree/app/package.json`；用 fake `icacls` 让 `worktree/app/package.json` 为 Low、worktree 根为 Medium。
  - 断言 `resolveLinkedWorktreeGitDir(worktree)` 返回 `main/.git/worktrees/wt`；`collectSessionIntegrityRoots` 同时包含 `main`、`worktree`、gitdir。
  - 断言 `inspectWindowsIntegrityPosture({ projectRoot: main, sessionCwd: worktree, scanProjectDescendants: true, runIcacls })` 返回 `ok:false` 且 `low` 包含 `app/package.json`。
  - 断言 `healWindowsIntegrityPosture({ projectRoot: main, sessionCwd: worktree, includeProjectRoot: true, scanProjectDescendants: true, runIcacls })` 修复该文件为 Medium、`posture.ok === true`。
- [ ] **Step 2: 运行测试确认失败**
  - `cd app && bun test tests/tools/bashWindowsSandbox.test.ts -t "linked worktree|sessionCwd"`
  - 期望：新增用例失败（函数/选项尚不存在）。
- [ ] **Step 3: 实现**
  - 在 `windowsIntegrityScan.ts` 增加 `.git` 指针文件解析（`gitdir:` + `commondir`，不 spawn git）；`collectProjectDescendantPaths` 的跳过表维持 `.agents`/`.git`/`node_modules`。
  - `inspectWindowsIntegrityPosture` 的 `paths` 使用 `collectSessionIntegrityRoots`；`scanProjectDescendants` 对 `projectRoot` 与 `sessionCwd` 分别扫描（去重，保持 5000 条上限）。
  - `healWindowsIntegrityPosture` 透传 `sessionCwd`，只修复 `posture.low` 中属于 `controlPlaneTargets`、`projectRoot`（显式 `includeProjectRoot`）或 `sessionCwd` 的路径；拒绝修复祖先 Low。
  - `spiWiringSandbox.ts` 的 `inspectIntegrity/repairIntegrity` 透传选项；`sandbox-handlers.ts` 解析 `cwd` 并校验其位于 `projectRoot` 之内（越界 400）；`diagnoseHandler.ts` 增加 `--cwd`/`--repair` 透传。
- [ ] **Step 4: 运行测试确认通过**
  - `cd app && bun test tests/tools/bashWindowsSandbox.test.ts tests/sandbox/winSandbox.test.ts`
  - Expected: PASS；既有“项目根 Low 默认不自动修”“includeProjectRoot 不修祖先”用例保持 PASS。
- [ ] **Step 5: Commit**
  - `git add packages/tool-runtime/src/tool-runtime/bash/windowsIntegrityScan.ts packages/tool-runtime/src/tool-runtime/bash/bashWindowsSandbox.ts app/src/entrypoints/spiWiringSandbox.ts app/src/infrastructure/http/handlers/sandbox-handlers.ts app/src/cli/handlers/diagnoseHandler.ts app/tests/tools/bashWindowsSandbox.test.ts`
  - `git commit -m "fix(sandbox): scope Windows integrity audit and repair to session worktrees"`

---

### Task 2: linked worktree gitdir 写入覆盖 + 共享 Temp 根授权收敛

**Files:**
- Modify: `packages/tool-runtime/src/tool-runtime/bash/bashLandlockExec.ts:507-636`
- Modify: `packages/tool-runtime/src/tool-runtime/shell/windowsShellSandbox.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/bash/bashWindowsSandbox.ts`（`detectBroadGrantRoot` / 临时目录守卫）
- Test: `app/tests/tools/worktreeGitSandboxTargets.test.ts`（新建）
- Test: `app/tests/tools/bashWindowsSandbox.test.ts`

**Interfaces:**
- Produces:
  - `export interface GitWriteContext { gitDir: string; commonGitDir: string; repoRoot: string; }`
  - `export function resolveGitWriteContext(root: string): GitWriteContext | null`（替换 `resolveGitDirForCommand` 的调用方）
  - `export function resolveWindowsSandboxTempDir(pid?: number): string`（`shell/windowsShellSandbox.ts`，返回 `<tmpdir>/liri-sandbox-<pid>`）
- Consumes: `collectWorkspaceWriteTargetsForCommand(command: string, paths: readonly string[], cwd: string): string[]`、`beginWindowsBashGrants(dirs: string[], deps?)`、`buildWindowsShellSandboxEnv`。

- [ ] **Step 1: 写失败测试（`worktreeGitSandboxTargets.test.ts`）**
  - 构造 linked worktree 临时目录（`.git` 文件指向 `main/.git/worktrees/wt`），`collectWorkspaceWriteTargetsForCommand('git -C ... fetch', [], worktree)` 返回目标包含 `gitDir`（`.../.git/worktrees/wt`）与 `commonGitDir`（`.../.git`），`repoRoot` 为 `main`。
  - fake `icacls` 下 `beginWindowsBashGrants(targets)` 必须对 `.../.git/worktrees/wt` 发起授权；模拟 `git fetch` 写 `FETCH_HEAD` 不再因未覆盖该目录被拒。
  - `buildWindowsShellSandboxEnv` 返回的 `TEMP`/`TMP` 为 `resolveWindowsSandboxTempDir()`；`collectWorkspaceWriteTargetsForCommand` 对包含 `%TEMP%` 的命令不得把 `os.tmpdir()` 根目录作为授权目标，只授权专用 `liri-sandbox-*` 子目录。
- [ ] **Step 2: 运行测试确认失败**
  - `cd app && bun test tests/tools/worktreeGitSandboxTargets.test.ts`
  - 期望：新建用例失败（gitdir 缺失/Temp 根仍被授权）。
- [ ] **Step 3: 实现**
  - `resolveGitWriteContext`：先判 `root/.git` 是目录（主仓）还是文件（读取 `gitdir:`，解析 `<gitDir>/commondir`）；返回 `gitDir/commonGitDir/repoRoot = dirname(commonGitDir)`；保留旧 `resolveGitDirForCommand` 兼容导出（内部委托）。
  - `collectWorkspaceWriteTargetsForCommand`：当命令含 git 写动词时，同时收集 `gitDir` 与 `commonGitDir` 的既有元数据目标，不把整个共享 Temp 根纳入。
  - `windowsShellSandbox.ts` 创建/复用专用 temp 目录并注入 `TEMP/TMP`；`bashLandlockExec`/PowerShell sandbox 构造 env 时使用它。
  - `detectBroadGrantRoot` 增加系统临时根/AppData Temp 根识别（返回具体原因），`preflightGrants` 对裸 Temp 根 fail-closed 并提示改用专用 `liri-sandbox-*` 目录。
- [ ] **Step 4: 运行测试确认通过**
  - `cd app && bun test tests/tools/worktreeGitSandboxTargets.test.ts tests/tools/bashWindowsSandbox.test.ts tests/tools/powershellWindowsSandbox.test.ts`
  - Expected: PASS；原有 main repo `.git` 授权用例保持 PASS。
- [ ] **Step 5: Commit**
  - `git add packages/tool-runtime/src/tool-runtime/bash/bashLandlockExec.ts packages/tool-runtime/src/tool-runtime/shell/windowsShellSandbox.ts packages/tool-runtime/src/tool-runtime/bash/bashWindowsSandbox.ts app/tests/tools/worktreeGitSandboxTargets.test.ts app/tests/tools/bashWindowsSandbox.test.ts`
  - `git commit -m "fix(sandbox): cover linked worktree gitdir and isolate sandbox temp grants"`

---

### Task 3: 恢复事务、icacls 超时重试与孤儿 Low 自愈

**Files:**
- Modify: `packages/tool-runtime/src/tool-runtime/bash/bashWindowsSandbox.ts:1067-1356, 1829-2000`
- Test: `app/tests/tools/bashWindowsSandbox.test.ts`

**Interfaces:**
- Consumes: `revokeLabel(dir, restoreLevel, run, journalPath, pathExists)`、`releaseGrants`、`cleanupStaleWindowsBashGrants(deps)`、`healWindowsIntegrityPosture`（Task 1）。
- Produces: `release()` 与 `cleanupStaleWindowsBashGrants` 的失败条目必须回写 journal；修复动作遵循：保留已补 `WRITE_OWNER` 直至恢复成功 → 重试 `/setintegritylevel Medium` → 兜底 `/remove:g *S-1-16-4096` → 仍失败则保留 journal 并返回明确失败，不删除记录。

- [ ] **Step 1: 写失败测试（`bashWindowsSandbox.test.ts`）**
  - fake `icacls`：首次 `/setintegritylevel Medium` 返回 `Access is denied`，重新补 `(WO)` 后第二次成功；断言 grant 后 release 最终恢复 Medium、journal 清空、所有 `(WO)` 已撤。
  - fake `icacls`：revoke 超时（`killed:true` 一次）后 second attempt 成功；断言无 Low 残留。
  - 模拟“`app/package.json` Low、父目录 Medium、没有 journal 条目”：`healWindowsIntegrityPosture({ includeProjectRoot: true, sessionCwd: worktree, scanProjectDescendants: true })` 修复成功；`cleanupStaleWindowsBashGrants` 重试残留 journal 条目成功，不清除失败条目。
- [ ] **Step 2: 运行测试确认失败**
  - `cd app && bun test tests/tools/bashWindowsSandbox.test.ts -t "超时|Access is denied|孤儿|旧版无主"`
  - 期望：新增恢复事务用例失败。
- [ ] **Step 3: 实现**
  - `revokeLabel` 失败时不要先撤 `WRITE_OWNER`；按“补 WO → set Medium → remove Low SID”重试一次，只有成功后才撤 WO。
  - `releaseGrants` 对所有待恢复路径逐一尝试，不因单条失败中止；调用 `healWindowsIntegrityPosture` 仅用于控制面/显式 include 场景；失败条目保留 journal 并记录结构化 failure。
  - `cleanupStaleWindowsBashGrants` 对 journal 中失败条目继续重试；启动清理完成后对 `controlPlaneTargets` 执行 `healWindowsIntegrityPosture`（默认不修项目根）。
  - 失败日志保留 `dir` 与 `icacls` 原因便于定位；超时使用现有集中常量（不新增裸字面量），不改变现有超时错误文案契约测试的断言口径。
- [ ] **Step 4: 运行测试确认通过**
  - `cd app && bun test tests/tools/bashWindowsSandbox.test.ts`
  - Expected: 全部 PASS；`cleanup` 原有“失败保留台账”“私有 owner 不恢复”等用例保持 PASS。
- [ ] **Step 5: Commit**
  - `git add packages/tool-runtime/src/tool-runtime/bash/bashWindowsSandbox.ts app/tests/tools/bashWindowsSandbox.test.ts`
  - `git commit -m "fix(sandbox): make Windows integrity restore transactional and heal orphan Low labels"`

---

### Task 4: 运行时失败分型、指标与 daemon/恢复归因

**Files:**
- Modify: `packages/infra/src/utils/toolContract/ToolResult.ts`
- Modify: `packages/tool-runtime/src/tool-runtime/bash/bashLandlockExec.ts`、`packages/tool-runtime/src/tool-runtime/PowerShellTool/powershellWindowsSandbox.ts`
- Modify: `packages/infra/src/monitoring/metrics/SessionStabilityMetrics.ts`
- Modify: `app/src/chat/services/ToolExecutionService.ts`（`tools:invocation.end` 路径）
- Modify: `packages/query/src/query/ReActLoop.ts:1165-1210`
- Modify: `packages/service/src/session/storage/EventLogRepair.ts:324`、`packages/service/src/session/kernel/SessionRecovery.ts:68`
- Test: `app/tests/session/stability/stability-metrics.test.ts`
- Test: `app/tests/query/environmentBlockedTermination.test.ts`

**Interfaces:**
- Produces:
  - `ToolFailureKind` 增加 `'sandbox_integrity_blocked'`；bash/PowerShell 在完整性拒绝分支返回该 kind，而不是泛化 `safety_blocked`。
  - `SessionStabilityMetrics.ts` 新增：
    - 指标：`session_tool_failure_total{tool,failureKind}`、`session_sandbox_integrity_denied_total{tool}`、`session_circuit_breaker_total{reason}`、`session_synthetic_interrupt_total{reason}`
    - 函数：`recordToolFailure(tool: string, failureKind: string): void`、`recordSandboxIntegrityDenied(tool: string): void`、`recordCircuitBreaker(reason: string): void`、`recordSyntheticInterrupt(reason: string): void`
    - `SessionStabilitySnapshot` 新增：`toolFailuresByKind: Record<string, number>`、`sandboxIntegrityDeniedTotal: number`、`circuitBreakersByReason: Record<string, number>`、`syntheticInterruptsByReason: Record<string, number>`、`runtimeStartedAt: string`
  - `ReActLoop` 连续无效轮判定：全部失败工具为 `sandbox_integrity_blocked` 时走 `environment_blocked` 分支（不推进 `consecutiveInvalidTurns` 到 `circuit_breaker`），并生成非空可操作提示。
- Consumes: 现有 `MetricsService`、`SessionGateway`/`EventLogRepair`/`SessionRecovery` 的 recovery closer 应用点、Task 1–3 的完整性失败分类。

- [ ] **Step 1: 写失败测试（`stability-metrics.test.ts` / `environmentBlockedTermination.test.ts`）**
  - 测试 `recordToolFailure('bash','sandbox_integrity_blocked')`、`recordSandboxIntegrityDenied('bash')`、`recordCircuitBreaker('invalid_turns')`、`recordSyntheticInterrupt('interrupted')` 后 `getSessionStabilitySnapshot()` 包含对应计数与 `runtimeStartedAt`。
  - 构造 `ReActLoop`：连续 3 轮所有工具结果 `failureKind: 'sandbox_integrity_blocked'` ⇒ 不触发 `circuit_breaker`，`turn/end` 的 terminationReason 为 `environment_blocked` 且输出包含修复指引；另外 3 轮普通 `tool_error` 仍触发 `circuit_breaker`。
  - 在 `EventLogRepair` / `SessionRecovery` 的恢复 closer 应用路径补一条测试（或复用其既有测试文件断言）：应用 `terminationReason: 'interrupted'` 的 closer 后 `getSessionStabilitySnapshot().syntheticInterruptsByReason.interrupted` 递增。
- [ ] **Step 2: 运行测试确认失败**
  - `cd app && bun test tests/session/stability/stability-metrics.test.ts tests/query/environmentBlockedTermination.test.ts`
  - 期望：新增用例失败（字段/类型/行为不存在）。
- [ ] **Step 3: 实现**
  - 扩展 `ToolFailureKind` 与 bash/PowerShell 完整性拒绝结果；在 `ToolExecutionService` 的 `tools:invocation.end` 失败分支调用 `recordToolFailure`/`recordSandboxIntegrityDenied`。
  - `SessionStabilityMetrics` 按既有 `getOrCreateCounter` 模式实现新指标和快照聚合；`runtimeStartedAt` 使用模块初始化时间 ISO 字符串。
  - `ReActLoop` 在 all-tools-failed 判定时读取失败工具的 `failureKind`（结构化字段，禁止文本匹配）；全为 `sandbox_integrity_blocked` ⇒ `environment_blocked` 终止并输出指引（含 `GET /v1/sandbox/integrity` / 修复入口提示），其余保持 circuit breaker。
  - `EventLogRepair` / `SessionRecovery` 在应用 recovery closer 时调用 `recordSyntheticInterrupt(spec.terminationReason)`。
  - 注意：`mainRuntimeGuard.ts`/`ExitRecorder.ts`/`CrashRecoveryManager.ts` 已有并行改动，本任务不重写它们；仅在恢复事件应用点补指标/分型。
- [ ] **Step 4: 运行测试确认通过**
  - `cd app && bun test tests/session/stability/stability-metrics.test.ts tests/query/environmentBlockedTermination.test.ts tests/tools/bashWindowsSandbox.test.ts tests/tools/powershellWindowsSandbox.test.ts`
  - Expected: PASS；既有 `circuitBreakerMessage` / `reactLoopYield` 用例保持 PASS。
- [ ] **Step 5: Commit**
  - `git add packages/infra/src/utils/toolContract/ToolResult.ts packages/tool-runtime/src/tool-runtime/bash/bashLandlockExec.ts packages/tool-runtime/src/tool-runtime/PowerShellTool/powershellWindowsSandbox.ts packages/infra/src/monitoring/metrics/SessionStabilityMetrics.ts app/src/chat/services/ToolExecutionService.ts packages/query/src/query/ReActLoop.ts packages/service/src/session/storage/EventLogRepair.ts packages/service/src/session/kernel/SessionRecovery.ts app/tests/session/stability/stability-metrics.test.ts app/tests/query/environmentBlockedTermination.test.ts`
  - `git commit -m "feat(observability): classify sandbox integrity failures and expose runtime reliability metrics"`

---

### Task 5: 前端 attach 回放批处理与 React 更新深度回归

**Files:**
- Create: `client/src/stores/chat/streaming/replayUpdateBatcher.ts`
- Modify: `client/src/stores/chat/chat-message-actions.ts:798-946`（`attachStreamImpl`）
- Modify: `client/e2e/session-stability.spec.ts`
- Test: `client/src/stores/chat/__tests__/attachStream.test.ts`

**Interfaces:**
- Produces:
  - `export class ReplayUpdateBatcher<T>`（`push(item: T): void`、`flushNow(): void`、`dispose(): void`，构造函数 `(flush: (items: T[]) => void, options?: { flushIntervalMs?: number; schedule?: (cb: () => void, ms: number) => () => void })`）
  - `applyReplayChunks(chunks: StreamChunk[]): void` 在 `attachStreamImpl` 内按批调用 `attachAggregator.appendChunk` 并只对最终派生消息执行一次 `set({ messages })`。
- Consumes: `chatService.attachStream` 流、`EventBasedStreamAggregator`、`isCurrentUiSession` / `guardedCommit` / `isScopeCurrent`。

- [ ] **Step 1: 写失败测试（`attachStream.test.ts`）**
  - 构造 200 个 `text` chunk 的 `chatService.attachStream`；fake timers/schedule 下断言 `set` 对 `messages` 的调用次数 **≤ 2**（首帧与终态 flush，不含 finally 状态字段），最终 assistant 消息正文为 200 个 chunk 拼接结果。
  - 构造 `text` 流后立即 `error` chunk：断言先 flush 已到达 chunk 再写错误状态，最后 `mergeRefreshedMessages` 仍被调用一次。
  - abort/提前结束时断言 batcher `dispose()` 清理定时器，无悬挂 timer。
  - 扩展 `client/e2e/session-stability.spec.ts`：新增 `[BURST]` 场景（stub 以高频方式发送 ≥2000 个 chunk），流中刷新/重新 attach，断言最终正文完整且页面期间 `POST /v1/errors/report` 中无 `action:"attachStream"` 上报。
- [ ] **Step 2: 运行测试确认失败**
  - `cd client && bun run test -- src/stores/chat/__tests__/attachStream.test.ts`
  - 期望：新增高频回放用例失败（逐 chunk 调用 set/无 batcher）。
- [ ] **Step 3: 实现**
  - `ReplayUpdateBatcher` 使用 `setTimeout`（默认 16ms）聚合 `push` 的 chunk；`flushNow()` 同步清空队列并调用一次 `flush`；`dispose()` 取消定时器；调度函数可注入便于 fake timer 测试。
  - `attachStreamImpl` 中把当前 `applyReplayChunk(chunk)` 改为 `replayBatcher.push(chunk)`；`error`/`done`/`retryAfterCursorGap`/`finally` 前调用 `flushNow()`；`finally` 中 `replayBatcher.dispose()`。`flush` 内保持 `isCurrentUiSession`/`isScopeCurrent` 守卫与 `attachAssistantId` 逻辑。
  - 记录前端 attach 错误时保留现有 action `attachStream`；文档注释说明批处理目的（避免高频回放触发 React 嵌套更新）。
  - E2E 的 stub 协议在 spec 注释中补充 `[BURST]` 行为（若运行框架在仓库外，按现有 `session-stability.spec.ts` 标记约定实现）。
- [ ] **Step 4: 运行测试确认通过**
  - `cd client && bun run test -- src/stores/chat/__tests__/attachStream.test.ts src/components/ChatArea/__tests__/autoAttachRunningStream.test.ts`
  - `cd client && bun run typecheck`
  - Expected: PASS；既有 attach 全量用例保持 PASS。
- [ ] **Step 5: Commit**
  - `git add client/src/stores/chat/streaming/replayUpdateBatcher.ts client/src/stores/chat/chat-message-actions.ts client/src/stores/chat/__tests__/attachStream.test.ts client/e2e/session-stability.spec.ts`
  - `git commit -m "fix(client): batch attach replay updates to prevent React update depth errors"`

---

### Task 6: 验收、运行态修复与文档落盘

**Files:**
- Create/Modify: `.trae/specs/session-runtime-reliability-remediation-20261231-acceptance.md`
- Modify: `.trae/specs/session-stability-hardening-20261231-acceptance.md`（仅在验收项追加本轮结果）

- [ ] **Step 1: 运行全部相关自动化回归**
  - `cd app && bun test tests/tools/bashWindowsSandbox.test.ts tests/sandbox/winSandbox.test.ts tests/tools/powershellWindowsSandbox.test.ts tests/tools/worktreeGitSandboxTargets.test.ts tests/chat/shellTimeoutPolicy.test.ts tests/session/stability/stability-metrics.test.ts tests/query/environmentBlockedTermination.test.ts`
  - `cd app && bun run typecheck`
  - `cd client && bun run test -- src/stores/chat/__tests__/attachStream.test.ts`
  - `cd client && bun run typecheck`
  - Expected：全部 PASS；若 `lint:consts` 仍受并行任务存量影响，只记录不修改无关文件。
- [ ] **Step 2: 隔离运行真机 E2E（不触碰用户会话）**
  - 使用临时 `LIRI_HOME` + 脚本化 SSE LLM 替身运行 `cd client && STABILITY_E2E=1 E2E_BACKEND_URL=http://127.0.0.1:18990 bun run test:e2e -- e2e/session-stability.spec.ts`
  - Expected：原有 4 场景 + 新增 `[BURST]` 场景通过；无 `attachStream` 前端错误上报。
- [ ] **Step 3: 当前 workspace 标签修复验收**
  - 调用 `POST http://127.0.0.1:18990/v1/sandbox/integrity/repair`，body `{ "includeProjectRoot": true, "cwd": "E:\\PY\\Documents\\CODES\\PY_APP\\.agents\\worktrees\\fix-architecture-p0" }`；确认返回 `posture.ok === true`。
  - 手工检查 `icacls <worktree>\app\package.json` 为 `Medium`、`GET /v1/sandbox/integrity?cwd=<worktree>&scan=1` 返回 `ok:true, low:[]`。
  - 确认 `GET /v1/diagnostics/sandbox/probe?refresh=1` 返回 `effective=isolated` 且 `helper.present/runnable=true`。
- [ ] **Step 4: 写入验收报告并提交**
  - 记录测试命令/通过数、E2E 结果、标签修复前后证据、daemon 重启/恢复观测结果；关联既有 `auto-disconnect-daemon-restart-rca-20261231.md` 与 `stream-interruption-recovery-20261231.md` 的实施状态。
  - `git add .trae/specs/session-runtime-reliability-remediation-20261231-acceptance.md .trae/specs/session-stability-hardening-20261231-acceptance.md`
  - `git commit -m "docs(spec): record runtime reliability remediation acceptance"`

---

## 自检与依赖说明

- **Spec coverage：** Windows 完整性标签泄漏/恢复失败 → Task 1/2/3；worktree gitdir（`FETCH_HEAD`） → Task 2；`/v1/sandbox/integrity` 假绿 → Task 1；工具失败/熔断空回复/指标盲区 → Task 4；前端 `Maximum update depth` → Task 5；daemon 重启归因/优雅重启/attach 协议终态已分别由并行 spec（#2784、#2782/#2783）承接，本方案 Task 4 仅补其指标与恢复事件覆盖，实施时先合并它们，不重复改动同一文件。
- **Timeout 契约：** #2781（动态宿主上限/早校验）已落地，本方案不重复实现；Task 6 只做回归断言（工具描述显示当前宿主上限 300000ms）。
- **实施顺序：** `Task 1 → Task 2 → Task 3 → Task 4 → Task 5 → Task 6`。Task 1 提供 `sessionCwd` 作用域能力，Task 2/3 复用它；Task 4 依赖 Task 1–3 的新失败类型/恢复结果；Task 5 可并行于后端任务，但有独立测试文件。
