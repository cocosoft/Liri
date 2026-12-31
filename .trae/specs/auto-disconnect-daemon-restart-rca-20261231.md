# 会话自动断开根因排查方案（daemon 重启/替换导致 crashRecovery paused）

- 状态：🔍 根因排查中（已确证直接触发事件，待确认重启发起方）
- 日期：2026-12-31
- 来源会话：`session_myay243za3d8441186`
- 关联 issue：#2782、#2783（流式中断误报/attach 终态）；本次新增：[#2784 daemon 重启无优雅 drain/活跃会话被 crashRecovery paused 导致自动断开](https://github.com/cocosoft/Liri/issues/2784)
- 关联代码/证据：
  - `app/src/bootstrap/gracefulShutdown.ts`、`app/src/infrastructure/http/shutdownRequest.ts`、`packages/infra/src/runtimeHost/ExitRecorder.ts`
  - `packages/service/src/session/recovery/CrashRecoveryManager.ts`、`packages/service/src/session/gateway/`
  - 会话内核事件：`C:\Users\csdnc\.pyapp\data\session-kernel\s_session_myay243za3d8441186\events.v2.jsonl`（seq 6922–6924）
  - 守护进程日志：`C:\Users\csdnc\.pyapp\data\logs\app.log`（08:44–08:46）
  - 健康采样：`C:\Users\csdnc\.pyapp\data\runtime-health-prev.jsonl`

## 1. 现象（已确认）

2026-12-31 16:44–16:46（Asia/Shanghai，UTC 08:44–08:46）`session_myay243za3d8441186` 在正常执行工具调用时突然中断：

- 08:44:03.442 模型发起工具调用 `call_00_D3T6yraTGuNwu4O1sd443645`（bash `where bun`）；
- 08:44:04.794 模型发起下一工具调用 `call_00_iFBBxaa2n2P3VPnvLD1p7156`（python 运行 `bun run ../scripts/lint-consts.ts`）；
- 08:44:18.650 日志出现新的 `main :: 应用启动 - 模式: daemon`；
- 08:44:20.660 `session:crashRecovery :: 会话已暂停（崩溃恢复）`，`sessionId=session_myay243za3d8441186, idleMs=13724`；
- kernel events（seq 6922–6924）：
  - `tool/result`：`工具调用在记录开始后中断，未持久化结果。请先确认外部状态；仅对只读或幂等操作可直接重试。`（isError=true）
  - `turn/end`：`{turn: 11, finishReason: "canceled", synthetic: true, terminationReason: "interrupted"}`
- `session.json` 状态变为 `paused`（16:44:05 之后）；
- 前端表现为 SSE 断开/“自动断了”（并可能触发 #2782 的“流式响应中断”错误）。

## 2. 已证实事实（时间线）

| 时间（UTC） | 事实 | 证据 |
|---|---|---|
| 04:59:30 | 旧 daemon PID 50528 启动，build `7cf761e54` | runtime-health-prev / app.log |
| 08:44:04 | 旧 daemon 最后一次 health 采样（uptime 13,490,503ms，rss 1393.7MB） | runtime-health-prev.jsonl |
| 08:44:10 | 旧 daemon 最后一条沙箱 `windows-revoke` 日志 | app.log |
| 08:44:18 | 新 daemon 启动（PID 48772，build `c88b2c53a`；commit `c88b2c53a` 时间 16:43:49+08） | app.log: 应用启动/启动完成 |
| 08:44:19 | `core:exit :: 上次退出信息（正常退出）` 仍显示 `exitAt=2026-12-05T13:32:35.066Z`，**没有旧进程 08:44 的退出记录** | app.log |
| 08:44:20 | crashRecovery 把 session_myay 置 `paused`，`recovered:0, paused:1` | app.log / session:crashRecovery |
| 08:45:41 | 再次新 daemon 启动（build `16f96f3d3`；commit `16f96f3d3` 时间 16:45:17+08），PID 52612 | app.log |
| 08:46:01 | 当前 daemon health 启动 (pid 52612, build 16f96f3d3) | runtime-health.json / runtime-health-prev |

**结论（已证实）**：

1. 直接原因是 **daemon 进程被重启/替换**，不是模型 Provider 流失败、SSE 超时或客户端主动停止；
2. 旧 daemon 没有留下正常退出记录（`ExitRecorder` 仍读到 12-05 的旧记录），也未见 graceful shutdown/drain 日志，判断为被外部终止/强杀或未走优雅退出路径；
3. 新 daemon 启动后 `crashRecovery` 将仍处于 running 的会话直接 `paused`，将未完成 tool result 合成 `interrupted`，turn 合成 `canceled/synthetic`；
4. 两次重启时间分别与 commit `c88b2c53a`、`16f96f3d3` 的提交时间高度对齐，**强烈怀疑是开发/验证流程（提交后重启 daemon 做验证）或外部脚本/agent 重启造成**，但尚未确认具体发起方。

## 3. 根因假设与待确认项

| 假设 | 说明 | 如何确认 |
|---|---|---|
| H1（最可能）外部/开发验证流程重启 daemon | 另一开发流程/agent 提交后重启服务以验证新 build，直接 kill 旧进程并启动新进程，未 drain 活跃会话 | 核对 08:44/08:45 前后 commit c88b2c53a/16f96f3d3 的提交者/会话/脚本；检查 shell history、进程父链、watcher/auto-restart 脚本；在日志中补记 parentPid/initiator/signal |
| H2 daemon 被硬杀/崩溃 | 旧进程无 graceful 退出记录，可能 SIGKILL/OOM/外部 taskkill | 查 Windows 事件日志、WER、内存压力；给 SIGTERM/SIGINT/uncaughtException 与 ExitRecorder 落盘补全；核对 1.39GB RSS 是否触发 OOM |
| H3 单实例/端口交接缺陷 | 新 daemon 不等旧 daemon 释放 18990/锁就启动（或旧锁过期），造成并发/替换 | 检查 `.liri.lock` 的 pid/parent/startedAt、端口占用日志、启动时 lock 失败/过期分支；补 single-instance 交接测试 |
| H4 crashRecovery 策略过激 | 即使是无活跃请求的异常退出，也会把有未完成 turn 的会话一律 paused，且不告知原因/不自动恢复 | 复核 `CrashRecoveryManager.recoverAfterCrash` 分支与 `kernelRuntimeProvider` synthetic interrupted 生成；对比 planned restart vs crash 语义 |
| H5 流式协议/客户端误报（叠加因素） | 即使后端重启，客户端把断线统一报“流式响应中断”，与真实失败混淆（已开 #2782/#2783） | 见 #2782/#2783 的修复；本次根因排查负责服务端 restart 生命周期 |

## 4. 根因排查执行计划

### 步骤 1：确认重启发起方（P0，当天）

1. 对 08:44:18 / 08:45:41 两次启动，回溯其父进程/启动者：
   - 查 `Get-CimInstance Win32_Process` 进程树历史/WMI 启动时间；
   - 核对 commit `c88b2c53a`、`16f96f3d3` 对应提交会话/脚本是否包含 restart/kill daemon 命令；
   - 检查是否有 watcher/restart 脚本（仓库 `watch.ts`、dev 脚本、TS/DSH 验证脚本）在提交后执行重启；
   - 查 `core:exit` 记录文件（`ExitRecorder` 路径）与旧 PID 50528 最后状态，确认是否 graceful。
2. 产出《重启发起方证据清单》（时间、pid、父 pid、命令、发起会话/脚本）。

### 步骤 2：验证优雅退出/单实例链路（P0）

1. 在测试环境复现：启动长工具回合 → 对 daemon 发送 SIGTERM / 触发重启脚本 → 观察：
   - 是否 flush 活跃事件、写 `turn/end`、释放锁、写 ExitRecorder；
   - 是否广播会话暂停/重启原因；
   - 是否存在新旧 daemon 同时监听/锁竞争。
2. 检查 `gracefulShutdown.ts` / `shutdownRequest.ts` / `main` 信号处理：是否有 drain 活跃会话步骤、超时上限、退出记录路径；`kill` 是否绕过 HTTP `/shutdown`。
3. 检查 `.liri.lock` 单实例逻辑在重启场景的交接（禁旧进程未退出时双开；启动失败不覆盖旧锁）。

### 步骤 3：验证 crashRecovery 语义（P0）

1. 对比“正常关闭（clean shutdown）”与“崩溃/强杀（crash）”的恢复：
   - planned restart 应写 shutdown reason；不应把 planned shutdown 当 crash；
   - 有活跃 turn 时：先广播/持久化明确 `terminationReason`（如 `daemon_restart`），再决定 paused 还是可恢复（可配置 auto-resume / 用户确认）；
   - 未完成 tool call 的结果标记/重试策略：只读幂等可自动重试，写操作需人工确认（当前文案已有，但不应产生无归因 synthetic canceled）。
2. 补回归用例：SIGTERM during active turn、强杀后重启恢复、planned restart 恢复、session_myay 场景回放。

### 步骤 4：落实防护与修复（P1）

1. **优雅重启机制**：统一 daemon 重启入口（API/SIGTERM）先停止接新请求、drain 活跃流/turn（有界超时）、写 `request/end`/`turn/end`（含 `daemon_restart`）、flush 事件、写 ExitRecorder、广播 `session:paused`/`session:interrupted` 原因，再退出；
2. **禁止静默硬杀**：开发/验证脚本不得直接 `taskkill/bun` 替换运行中的 daemon；提供 `restart --graceful` 并记录发起者；若超时强杀需落盘记录；
3. **单实例交接**：`lock` 包含 owner pid/parent/build/startedAt，启动检测旧进程存活则走 drain 交接或拒绝启动；防双 daemon；
4. **恢复策略**：`CrashRecoveryManager` 区分 `clean restart` / `crash` / `external kill`；session_myay 这类仍有活跃 turn 的会话在 planned restart 时尽量自动续跑或明确提示可恢复，不要无声 paused；
5. **可观测性**：启动/退出日志记录 `pid parentPid buildCommit signal shutdownReason activeSessionsDrained`；健康文件/数据库记录上一次退出原因；UI 显示“服务重启导致本轮中断（已保存进度，可继续）”而非笼统断线。

### 步骤 5：验收

- 场景 A：活跃 long turn 期间触发优雅重启 → 不出现“自动断了”无归因；事件/turn 收口完整；会话状态/原因明确；客户端显示重启提示，可继续；
- 场景 B：直接强杀 daemon 后重启 → crashRecovery 标记明确 `crashed`，不伪造正常退出；用户看到可恢复/可继续状态；
- 场景 C：两次连续提交/重启验证不再导致其他活跃会话被静默 paused；
- 补单测/集成测试覆盖 `CrashRecoveryManager`、ExitRecorder、graceful restart、lock 交接。

## 5. 立即行动项

- [ ] 确认 08:44:18 / 08:45:41 重启发起方（优先排查提交 c88b2c53a/16f96f3d3 的验证脚本/会话）；
- [ ] 给 daemon 启动/退出补 `parentPid/initiator/signal` 日志，避免下次只有时间相关无法归因；
- [ ] 检查并禁止验证脚本在活跃会话期间硬重启 daemon（改为 graceful drain 或显式允许窗口）；
- [ ] 结合 #2782/#2783 的客户端/协议修复，统一“daemon 重启”终态表达；
- [ ] 补 planned-vs-crash recovery 测试。

## 6. 关联 issue

- #2782 客户端流式中断误报/续传修复
- #2783 attach 协议终态/游标修复
- #2784 daemon 重启无优雅关闭/活跃会话被 crashRecovery paused（本方案对应 issue）
