# 会话运行时可靠性与 Windows 写隔离修复验收报告

- 日期：2026-12-31
- Issue：[#2785 Windows 写隔离完整性标签泄漏 + linked worktree gitdir 授权缺口导致会话工具大面积失败](https://github.com/cocosoft/Liri/issues/2785)
- 修复方案：`.trae/specs/session-runtime-reliability-remediation-20261231.md`
- 来源会话：`session_myay243za3d8441186`
- 状态：✅ 实施与自动化验收通过；运行态 Low 标签已修复；**live daemon 重启与隔离 E2E 留待维护窗口**（见 §5 遗留项）

## 1. 实施提交

| 任务 | 提交 | 内容 |
|---|---|---|
| Task 1 | `7d1bc3e3a` | 会话/worktree 作用域完整性巡检与修复（`sessionCwd`、linked worktree gitdir、`cwd` 校验、修复 API/CLI） |
| Task 2 | `d868b044e` | linked worktree gitdir + commonGitDir 写授权；专用 `liri-sandbox-<pid>` Temp 叶子目录；拒绝裸系统 Temp 根与 `%TEMP%` 根授权 |
| Task 3 | `230fb4493` | 恢复事务：revoke 缺 WO 时补授重试（成功后才撤）、启动清理保护失败条目的 WO；新增超时/拒绝访问回归 |
| Task 4 | `96ba838e8` | `sandbox_integrity_blocked` 失败分型、工具/沙箱/熔断/合成中断指标、ReActLoop 环境阻塞指引、恢复 closer 指标 |
| Task 5 | `70239d764` | 前端 `ReplayUpdateBatcher` 批处理 attach 回放、`[BURST]` E2E（与本计划并行落地） |
| Task 6 | `617d29fe1` | `healWindowsIntegrityPosture` 不再因 `includeProjectRoot` 隐式全树扫描；Low 文件缺 WO 时补授重试恢复 |
| 审查修复 | `3475208e3` | Critical/Important 审查整改：cwd/gitdir realpath+作用域校验、`.git` 指针结构校验、带 cwd 默认扫描、commonGitDir 巡检/修复源、新失败分类同步 shell/恢复文案与测试、environment_blocked 指标 |

> 同期并行落地的相关提交：`939d42457`（timeout host cap 在 execute 阶段拒绝、schema 保持绝对上限）、`0ad05ec23`（#2784 daemon 优雅关闭 drain/exit provenance）等，均未纳入本计划的专门审查范围。

## 2. 自动化验收（2026-12-31 18:10，本机）

### 2.1 后端（`app/`）

命令：

```powershell
cd app
bun test tests/tools/bashWindowsSandbox.test.ts tests/tools/worktreeGitSandboxTargets.test.ts tests/tools/powershellWindowsSandbox.test.ts tests/tools/bashLandlockExec.test.ts tests/sandbox/winSandbox.test.ts tests/chat/shellTimeoutPolicy.test.ts tests/session/stability/stability-metrics.test.ts tests/query/environmentBlockedTermination.test.ts tests/session/eventLogRepairChain.test.ts tests/http/sandboxIntegrityScope.test.ts tests/cli/diagnoseIntegrity.test.ts tests/query/circuitBreakerMessage.test.ts tests/query/reactLoopYield.test.ts tests/chat/toolFailureRecovery.test.ts
bun run typecheck
cd ../packages/tool-runtime && bun test src/tool-runtime/shell/__tests__/shellExecutor.test.ts src/tool-runtime/shell/__tests__/shellHints.test.ts
```

结果：

- 测试：**264 pass / 0 fail**（14 files，857 expect，5.42s）；package shell 测试 **11 pass / 0 fail**。
- `bun run typecheck`：**exit 0**（app）；此前 client typecheck 也 exit 0。
- 失败分类/覆盖相关专项测试：`toolFailureRecovery` / `toolFailureText` / `toolFailureKindWiring` / `toolFailureKindReadout` / `toolFailureClassification` / `toolFailureKindCoverage` **52 pass / 0 fail**。
- 审查整改新增用例：symlink/junction 越界 cwd 拒绝、恶意 `.git` 指针拒绝、cwd 默认 `scan=true`、commonGitDir Low 修复、heal 显式扫描/WO 重试、shell 新失败分类对齐、`environment_blocked` 指标计数。

任务专项结果（执行时记录）：

- Task 1：`bashWindowsSandbox` + `winSandbox` + API/CLI scope 相关 102/102 pass；Task 6 追加 2 个 heal 回归后 `bashWindowsSandbox`+scope+CLI 84/84 pass。
- Task 2/3：沙箱授权/恢复相关 160/160、112/112 pass。
- Task 4：指标/环境阻塞/恢复/熔断相关 159/159 pass。
- 说明：验收期间基线 `environmentBlockedTermination.test.ts` 中 `permission_denied/safety_blocked` 的旧期望已按 #2647 语义更新；`sandbox_integrity_blocked` 走环境阻塞独立预算。

### 2.2 前端（`client/`）

命令：

```powershell
cd client
bun run test -- src/stores/chat/__tests__/attachStream.test.ts src/components/ChatArea/__tests__/autoAttachRunningStream.test.ts
bun run typecheck
```

结果：

- 测试：**21 pass / 0 fail**（2 files，attachStream 15 项含 200 chunk 批处理、error 前 flush、提前中止清理定时器）。
- `bun run typecheck`：**exit 0**。

## 3. 运行态验证与当前 workspace 修复

### 3.1 沙箱探针

`GET /v1/diagnostics/sandbox/probe?refresh=1`（当前 daemon）：

- `effective: "isolated"`，`gate.mode: "windows-low-il"`，`config.enabled/bashEnabled/failClosed = true/true/true`；
- `helper.present = true`、`helper.runnable = true`（`E:\PY\Documents\CODES\PY_APP\bin\win-sandbox-run.exe`）；
- `affectedTools: ["bash","powershell","code_run"]`。

### 3.2 残留 Low 标签修复（实际 ACL）

修复前（取证）：

- `...\.agents\worktrees\fix-architecture-p0\app\package.json`：`Mandatory Label\Low Mandatory Level:(I)(NW)`；
- worktree 根与 `app` 目录已是 `Medium`，但遗留临时 `PY_PC_V\csdnc:(WO)`；
- linked worktree gitdir `...\.git\worktrees\fix-architecture-p0` 为 `Medium`，同样遗留临时 `(WO)`；
- 旧版 `/v1/sandbox/integrity` 仅覆盖主 `projectRoot`，返回 `ok:true, low:[]`（假绿）。
- `~/.pyapp/data/bash-win-integrity-grants.json`：`entries=0`、`writeOwners=105`（历史遗留台账）。

修复动作：

- 使用新代码 `healWindowsIntegrityPosture({ projectRoot: main, sessionCwd: <worktree>/app/package.json, includeProjectRoot: true, scanProjectDescendants: false, platform: 'win32' })`：
  - 首次 set Medium 因缺 WO 返回 `拒绝访问`（复现根因）；补授临时 `(WO)` 后重试成功并撤销临时 WO。
  - 返回 `repaired: ["...\\fix-architecture-p0\\app\\package.json"]`，`posture: { ok: true, low: [], unreadable: [] }`。
- 修复后 `icacls ...\app\package.json`：`Mandatory Label\Medium Mandatory Level:(NW)`。

### 3.3 未执行/待维护窗口事项

1. **live daemon 重启**：验收后已对旧 daemon（PID 43728，build `e98f798d4`）执行 `POST /v1/system/shutdown` 优雅关闭；`last-exit.json` 记录 `reason=graceful, code=0, pid=43728, parentPid=52680, message=http_shutdown`（#2784 退出归因已生效）；随后启动新 daemon（PID 52892，build `032fac3c2`，`/v1/app/info` startedAt `2026-12-31T10:04:57.999Z`），`/v1/health/report` = `healthy`，`/v1/diagnostics/sandbox/probe?refresh=1` 返回 `effective=isolated`、`helper.present/runnable=true`。当前磁盘 HEAD 为 `f1b232d2d`（晚于启动），运行中 `032fac3c2` 与磁盘存在 `commit_changed` drift；下次维护窗口再优雅重启即可加载 Task6 heal 修复与最新格式。旧 daemon 遗留的 `writeOwners` 由新代码启动清理路径处理（含 worktree 根/package.json/gitdir 的旧 `(WO)`）。启动清理已观察到旧 journal 对系统 Temp 根的 120s 重试超时，但不阻碍当前 Low 修复/写授权；`scan=1` 全树巡检仍受逐路径 `icacls` 性能限制（见第 4 项）。
2. **隔离 E2E**：`client/e2e/session-stability.spec.ts` 默认跳过，需要 `STABILITY_E2E=1` + 隔离后端 + 脚本化 SSE LLM 替身；仓库内未找到已入库的替身脚本，本轮未临时搭建/运行。命令保留：
   `cd client && STABILITY_E2E=1 E2E_BACKEND_URL=http://127.0.0.1:18990 bun run test:e2e -- e2e/session-stability.spec.ts`
3. **daemon 重启/合成中断根因**：由并行 spec `.trae/specs/auto-disconnect-daemon-restart-rca-20261231.md`（#2784）与 `.trae/specs/stream-interruption-recovery-20261231.md`（#2782/#2783）承接；本方案只补失败分型、指标与前端批处理。
4. **全树扫描性能**：`inspectWindowsIntegrityPosture/healWindowsIntegrityPosture` 在 `scanProjectDescendants=true` 时仍按既有方式对最多 5000 个路径逐个调用 `icacls`；本轮已改为仅在显式要求时扫描，避免 `includeProjectRoot` 隐式触发全树扫描。后续如需高频调用修复 API，建议按 journal/已知 Low 路径批处理优化。

### 3.4 审查发现与处置

独立审查发现的 Critical/Important 项已在 `3475208e3` 处理：

- **Critical 路径越界**：`parseIntegrityScopeQuery/parseIntegrityRepairOptions` 使用 realpath（解析最近存在祖先）并按 projectRoot 真实路径校验，拒绝 symlink/junction 逃逸；linked worktree 解析校验标准 `.git/worktrees/<name>` 结构（`commondir` 指向 common `.git` + `HEAD` 存在），并在 `resolveGitWriteContext/collectSessionIntegrityRoots` 中校验 cwd/gitDir/commonGitDir 均落在 repoRoot 内。
- **Important 假绿**：带 `cwd` 的 GET 默认 `scan=true`；`collectSessionIntegrityRoots` 纳入 `commonGitDir`，修复 Low 时优先修复 `low.source`（祖先显式标签）。
- **Important 分类一致性**：`shellExecutor.test.ts` 期望更新；`toShellFailureKind`、`normalizeShellFailureKind`、`shellFailureKindForCode`、`classifyToolFailure` 均纳入 `sandbox_integrity_blocked`；`environment_blocked` 终止计入 `circuitBreakersByReason`。

审查遗留 Minor（非阻断、已记录）：`revokeLabel` 仍以 journal 记录判断是否已有 WO（ACE 漂移时可能需实际 ACL 回读）；临时沙箱目录为 per-process 而非 per-run，历史 `liri-sandbox-*` 无清理；`classifyWindowsSandboxFailure` 的 `integrity` 文本匹配仍较宽。

## 4. 验收结论

- 根因修复均已落盘并提交：完整性标签泄漏与恢复事务、linked worktree gitdir 授权、专用 Temp 授权收敛、会话/worktree 作用域巡检/修复、工具失败分型与环境阻塞指引、稳定性指标扩展、前端 attach 回放批处理。
- 自动化测试与 typecheck 全部通过；运行态实际 Low 文件已修复为 Medium 并通过新巡检确认 `ok:true`。
- 遗留项（live daemon 重启加载新代码、隔离 E2E 真机复跑）均已在 §3.3 明确记录，不伪装为已完成。
