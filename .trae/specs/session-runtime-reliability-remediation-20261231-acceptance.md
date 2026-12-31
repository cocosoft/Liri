# 会话运行时可靠性与 Windows 写隔离修复验收报告

- 日期：2026-12-31
- Issue：[#2785 Windows 写隔离完整性标签泄漏 + linked worktree gitdir 授权缺口导致会话工具大面积失败](https://github.com/cocosoft/Liri/issues/2785)
- 修复方案：`.trae/specs/session-runtime-reliability-remediation-20261231.md`
- 来源会话：`session_myay243za3d8441186`
- 状态：✅ 全部完成：自动化验收、隔离 E2E 5/5、live daemon 重启加载最新代码、运行态 Low/WO 清理（含 worktree/主仓库深层残留）、`scan=1` 批量扫描性能优化均验证通过；无剩余阻断或非阻断功能项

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
| 审查 Minor 跟进 | `3ce025ad9` | revoke 失败即使 journal 记录过 WO 也按实际 ACL 重试补授（防台账/ACE 漂移）；收窄 `classifyWindowsSandboxFailure` 文本匹配，避免非 Low 的 integrity 错误误判 |
| E2E 投影修复 | `5d5b2f786` | 回放投影覆盖：投影正文为流式短桩时保留投影富块（status 等）并采用事件聚合完整正文，修复切回会话后正文块停在短桩的 E2E 波动 |
| 启动清理优化 | `54bf4797b` | `cleanupStaleWindowsBashGrants` 跳过并剪除系统 Temp 根等宽根 `writeOwners`，避免每次启动对 Temp 根 icacls 120s 超时（实测启动 ~20s、台账 `writeOwners` 105→0） |
| 临时目录清理 | `5a5195e6b` | `cleanupStaleWindowsSandboxTempDirs`：启动清理超 24h 的 `liri-sandbox-*` 叶子目录（跳过当前 pid、不递归跟随 symlink、不阻塞启动） |
| 扫描性能优化 | `ff1c91334` | Windows 完整性后代扫描改用批量原生 API 路径（`windowsIntegrityBatchScan`），逐路径并发 64 作为回退；worktree `scan=1` 实测 ≈98.9s → ≈3.28s |

> 同期并行落地的相关提交：`939d42457`（timeout host cap 在 execute 阶段拒绝、schema 保持绝对上限）、`0ad05ec23`（#2784 daemon 优雅关闭 drain/exit provenance）等，均未纳入本计划的专门审查范围。

## 2. 自动化验收（2026-12-31 18:10，本机）

### 2.1 后端（`app/`）

命令：

```powershell
cd app
bun test tests/tools/bashWindowsSandbox.test.ts tests/tools/worktreeGitSandboxTargets.test.ts tests/tools/powershellWindowsSandbox.test.ts tests/tools/bashLandlockExec.test.ts tests/sandbox/winSandbox.test.ts tests/chat/shellTimeoutPolicy.test.ts tests/session/stability/stability-metrics.test.ts tests/query/environmentBlockedTermination.test.ts tests/session/eventLogRepairChain.test.ts tests/http/sandboxIntegrityScope.test.ts tests/cli/diagnoseIntegrity.test.ts tests/query/circuitBreakerMessage.test.ts tests/query/reactLoopYield.test.ts tests/chat/toolFailureRecovery.test.ts tests/session/EventMessageDeriver.test.ts tests/tools/windowsIntegrityBatchScan.test.ts
bun run typecheck
cd ../packages/tool-runtime && bun test src/tool-runtime/shell/__tests__/shellExecutor.test.ts src/tool-runtime/shell/__tests__/shellHints.test.ts
```

结果：

- 测试：**295 pass / 0 fail**（16 files，932 expect，5.83s）；package shell 测试 **11 pass / 0 fail**。
- `bun run typecheck`：**exit 0**（app）；此前 client typecheck 也 exit 0。
- 失败分类/覆盖相关专项测试：`toolFailureRecovery` / `toolFailureText` / `toolFailureKindWiring` / `toolFailureKindReadout` / `toolFailureClassification` / `toolFailureKindCoverage` **52 pass / 0 fail**。
- 审查整改新增用例：symlink/junction 越界 cwd 拒绝、恶意 `.git` 指针拒绝、cwd 默认 `scan=true`、commonGitDir Low 修复、heal 显式扫描/WO 重试、shell 新失败分类对齐、`environment_blocked` 指标计数。

任务专项结果（执行时记录）：

- Task 1：`bashWindowsSandbox` + `winSandbox` + API/CLI scope 相关 102/102 pass；Task 6 追加 2 个 heal 回归后 `bashWindowsSandbox`+scope+CLI 84/84 pass。
- Task 2/3：沙箱授权/恢复相关 160/160、112/112 pass。
- Task 4：指标/环境阻塞/恢复/熔断相关 159/159 pass；E2E 暴露的投影 blocks 短桩修复回归 `EventMessageDeriver.test.ts` **25/25 pass**。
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

### 2.3 隔离 E2E（2026-12-31 18:27–18:31，临时 `LIRI_HOME` + 脚本化 SSE LLM 替身）

- 命令：`cd client && STABILITY_E2E=1 E2E_BACKEND_URL=http://127.0.0.1:18990 bun run test:e2e -- e2e/session-stability.spec.ts`
- 隔离方式：临时 `LIRI_HOME`（`%TEMP%\liri-e2e-2785\home`）启动隔离 `--http-only` 后端，本地临时脚本化 SSE LLM 替身（`127.0.0.1:39444`，provider/model `e2e-stub`）响应 `[LONG]/[SWITCH5]/[SWITCH35]/[RETRY]/[QUICK]/[STOP]/[BURST]`；未触达用户会话数据。
- 结果：**5 passed（2.1m）**：`[LONG]` 长流刷新自动 attach、`[SWITCH5]` 切会话 5s 自动 attach、`[SWITCH35]` 宽限到期安全收尾+立即重试、`[STOP]` 显式停止+立即重试、`[BURST]` 高频回放刷新重新 attach 且无 `attachStream` 错误上报。`client/test-results/.last-run.json` = `{"status":"passed","failedTests":[]}`。
- 过程中最初失败并非测试假失败：回放投影正文块为流式前导短桩时覆盖了更完整的事件聚合正文；修复 `EventMessageDeriver.selectProjectionBlocks`（`5d5b2f786`，保留投影富块并采用更完整事件正文）后 5/5 稳定通过。
- 说明：脚本化 LLM 替身仅存在于临时隔离目录（`%TEMP%\liri-e2e-2785\stub-llm.mjs`），未入库；spec 默认 `test.skip`，需显式 `STABILITY_E2E=1`。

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
- `~/.pyapp/data/bash-win-integrity-grants.json`：修复前 `entries=0`、`writeOwners=105`（历史遗留台账）；后续运行态清理已降至 `writeOwners=1`（仅剩余系统 Temp 根记录），宽根清理修复 `54bf4797b` 后最终为 `entries=[] / writeOwners=[]`；worktree 根/app/gitdir 的旧 `(WO)` 已撤销，worktree 根与 `app` 目录均为 `Medium (OI)(CI)(NW)`。

修复动作：

- 使用新代码 `healWindowsIntegrityPosture({ projectRoot: main, sessionCwd: <worktree>/app/package.json, includeProjectRoot: true, scanProjectDescendants: false, platform: 'win32' })`：
  - 首次 set Medium 因缺 WO 返回 `拒绝访问`（复现根因）；补授临时 `(WO)` 后重试成功并撤销临时 WO。
  - 返回 `repaired: ["...\\fix-architecture-p0\\app\\package.json"]`，`posture: { ok: true, low: [], unreadable: [] }`。
- 修复后 `icacls ...\app\package.json`：`Mandatory Label\Medium Mandatory Level:(NW)`。
- E2E 结束后对 worktree 复扫 `scan=1` 发现仍有大量继承残留 Low（旧父目录标签传播残留，根/app 已是 Medium 但既有子孙仍带旧 Low）；最终用一次性运维 Win32 `GetNamedSecurityInfo/SetNamedSecurityInfo` + 临时 `WRITE_OWNER` 批量恢复（排除 `node_modules/.git/.trae/.agents` 等）：worktree 14,728 项中 9,575 项 Low → 0 Low/0 error；主仓库 20,819 项中 `output` 下 4 个 Low 文件 → 0 Low；二次只读复核两处均 `low=0`（约 1.4–1.7s）。另有并发恢复路径（4980/4980 文件成功）与批量扫描后复扫 `GET /v1/sandbox/integrity?cwd=<worktree>&scan=1` 返回 `ok:true, low:[], unreadable:[]`（批量扫描前逐路径约 98.9s；当前实测 3.29s，见 §3.3 第 4 项）；抽样 `app/package.json`、`app/src/main.ts` 等均为 `Medium (NW)`。

### 3.3 运行态最终验证与剩余事项

1. **live daemon 最终状态**：在批量扫描优化提交后运行 daemon（`bun run src/main.ts daemon`）加载代码提交 `ff1c91334`；`/v1/app/info` 返回 `pid=48056`、`buildCommit=ff1c91334`、`drift.drifted=false`，启动耗时约 16.8s，`/v1/health/report` = `healthy`，`/v1/diagnostics/sandbox/probe?refresh=1` = `effective:isolated`、`helper.present=true/runnable=true`；`~/.pyapp/data/bash-win-integrity-grants.json` 最终 `entries=[] / writeOwners=[] / owners={}`；`/v1/monitor/metrics.sessionStability` 已包含全部新指标键；`/v1/sandbox/integrity?cwd=<worktree>&scan=0` 返回 `ok:true, low:[], unreadable:[]`，`scan=1` 返回 `ok:true, low:0, unreadable:0` 且耗时 ≈3.28s。旧 daemon 多次优雅退出记录见 `last-exit.json`（`reason=graceful, message=http_shutdown`）。验收文档提交后若推进了 HEAD，仅产生 docs-only commit 差异，可按需再优雅重启刷新 `buildCommit`。
2. **隔离 E2E**：已按 §2.3 完成 **5/5 passed**（临时 `LIRI_HOME` + 外部脚本化 SSE LLM 替身；未触碰用户会话数据）；临时替身脚本未入库，spec 默认跳过。
3. **daemon 重启/合成中断根因**：由并行 spec `.trae/specs/auto-disconnect-daemon-restart-rca-20261231.md`（#2784）与 `.trae/specs/stream-interruption-recovery-20261231.md`（#2782/#2783）承接；本方案只补失败分型、指标与前端批处理。
4. **全树扫描性能与深层残留修复**：`GET /v1/sandbox/integrity?cwd=<worktree>` 的 `scan=1` 已切换批量/原生 API 扫描路径（`ff1c91334`，`windowsIntegrityBatchScan`；`icacls` 逐路径并发 64 保留为回退），实测 worktree 4980 路径扫描由 ≈98.9s 降至 **≈3.28s**，返回 `ok:true, low:0, unreadable:0`。深层历史 Low 已全部清理：worktree 非 node_modules 区域 14,728 项中 9,575 项 Low → 0 Low/0 error；主仓库 20,819 项中 4 项 Low（`output` 下 JSON/TXT）→ 0 Low；worktree `node_modules` 递归（跳过 reparse point/`.git`）115,805 项中 97,550 项 Low → 0 失败（约 191.8s）；二次只读复核非 node_modules 两处均 `low=0`，抽检 `node_modules/.bin/tsc.bunx`、`node_modules/.bun/.../package.json` 均为 `Medium (NW)`。历史 `writeOwners` 已 105→0，旧 `(WO)` 已撤销，启动清理不再重复 120s icacls 超时。

### 3.4 审查发现与处置

独立审查发现的 Critical/Important 项已在 `3475208e3` 处理：

- **Critical 路径越界**：`parseIntegrityScopeQuery/parseIntegrityRepairOptions` 使用 realpath（解析最近存在祖先）并按 projectRoot 真实路径校验，拒绝 symlink/junction 逃逸；linked worktree 解析校验标准 `.git/worktrees/<name>` 结构（`commondir` 指向 common `.git` + `HEAD` 存在），并在 `resolveGitWriteContext/collectSessionIntegrityRoots` 中校验 cwd/gitDir/commonGitDir 均落在 repoRoot 内。
- **Important 假绿**：带 `cwd` 的 GET 默认 `scan=true`；`collectSessionIntegrityRoots` 纳入 `commonGitDir`，修复 Low 时优先修复 `low.source`（祖先显式标签）。
- **Important 分类一致性**：`shellExecutor.test.ts` 期望更新；`toShellFailureKind`、`normalizeShellFailureKind`、`shellFailureKindForCode`、`classifyToolFailure` 均纳入 `sandbox_integrity_blocked`；`environment_blocked` 终止计入 `circuitBreakersByReason`。

后续 Minor 跟进（`3ce025ad9`）：`revokeLabel` 恢复失败时即使 journal 记录过 WO 也按实际 ACL 重试补授（修复台账/ACE 漂移）；`classifyWindowsSandboxFailure` 已收窄匹配，避免非 Low 的 integrity 错误误判。

后续 Minor 跟进（`54bf4797b` / `5a5195e6b` / `ff1c91334`）：启动清理跳过并剪除宽根 `writeOwners`（系统 Temp 根不再触发 120s icacls 超时；实测启动约 16.8s、台账 `writeOwners` 105→0）；启动时清理超 24h 且非当前 pid 的历史 `liri-sandbox-*` 叶子目录（不递归跟随 symlink、不阻塞启动）；后代巡检改用批量原生 API（并发 64 作为回退）使 `scan=1` 由 ≈98.9s 降至 ≈3.28s，并修复 heal 同源越界失败条目逐条上报；worktree 9,575 项与主仓库 4 项历史继承 Low 已全部清理，只读复核两处均 `low=0`。**审查记录的非阻断 Minor 至此全部闭环。**

## 4. 验收结论

- 根因修复均已落盘并提交：完整性标签泄漏与恢复事务、linked worktree gitdir 授权、专用 Temp 授权收敛、会话/worktree 作用域巡检/修复、工具失败分型与环境阻塞指引、稳定性指标扩展、前端 attach 回放批处理，以及 E2E 暴露的 `EventMessageDeriver` 投影正文覆盖修复。
- 自动化测试与 typecheck 全部通过（app 295/295、失败分类 52/52、package shell 11/11、client attach 21/21、EventMessageDeriver 相关 46/46）；隔离 E2E **5/5 passed**（2.1m）；运行态实际 Low 文件已修复为 Medium 并通过新巡检确认 `ok:true`。
- live daemon 已优雅重启加载最新代码（`ff1c91334`，`drift.drifted=false`，`healthy`，探针 `effective=isolated`，新指标字段与 `cwd` 完整性 API 已上线）；历史 `writeOwners` 105→0，worktree 根/package/gitdir 旧 `(WO)` 已撤销；worktree 14,728 项与主仓库 20,819 项历史残留 Low 已全部恢复 Medium，复扫 `low=0`。
- 全树扫描性能已通过批量原生 API 优化（`scan=1` ≈3.28s）；本轮计划记录的阻断项与非阻断 Minor 均已闭环，无剩余功能项。
