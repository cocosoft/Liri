# 会话稳定性整改验收报告（2026-12-31）

> 依据：`.trae/specs/session-stability-hardening-20261231.md`
> 目标：杜绝“中断 → 重试 → 再失败”链，固化回归测试与稳定性指标门禁，并完成 daemon 重启/基础验收。

## 1. 基线（T0）

- 事故样本：`session_my6pksam3f71d141f2`（46 turns / 755 messages / ~63.26M tokens；历史 11 个非正常收尾，2 次 `SimpleMutex: acquire timeout after 30000ms` 空回复）。事件/检查点位于 `%USERPROFILE%\.pyapp\data`（checkpoints / transcripts / session-kernel projection cache）。
- 开发环境崩溃证据：`logs/client-restart-20261230-225758.err.log`，Windows `EBUSY` 路径为
  `client/src/components/workbench/.WorkbenchDirectoryPage.tsx.26856...tmpdir/WorkbenchDirectoryPage.tsx.tmp`。
- 运行态（整改前）：源码 daemon `pid=10100`（2026-12-31 08:06 启动，`bun run src/main.ts daemon`），18990 端口；`/v1/health/report` 返回 `degraded`（仅 memory `warning`，RSS ~1.17GB，session-kernel/event-log ok）；旧二进制 `dist/build-info.json` 为 `ecf07bd`（2026-12-19，未作为本次运行载体）。
- HEAD 已包含前置修复：#2701/#2736/#2738/#2739/#2740/#2742/#2743/#2744/#2746/#2748/#2749/#2750；本次补 #2745、Task 7 指标与缺失回归/门禁。

## 2. 本次落地（T1–T8）

| Task | 结果 | 主要提交/文件 |
|---|---|---|
| T1 收尾顺序/中止链/有界锁等待 | 完成 | `13571e0da`（#2750 收尾顺序）+ `7979a8d7f`（#2745）；`sessionMutexAcquire.ts` 有界等待 1s（超时抛可读“上一条回复仍在生成中”，不等 30s）；abort 不再提前删 controller；controller 清理统一移入 `finalizeStreamFlow` 的 finally（`releaseStreamOwnership` 之后，失败路径同样清理）；`ChatOrchestrator` finally await 内层生成器关闭（2s 上限，超时/错误告警并释放作用域）。新增 `app/tests/session/stability/{abort-chain,abort-finalize-order,abort-state}.test.ts` |
| T2 attach/自动接回/宽限协议 | 完成（含真机 E2E 暴露竞态修复） | `070d8c71b`；ChatArea 新增 `visibilitychange` 回前台 `nudgeRuntimeProbe`；attach 成功取消失效宽限定时器并重新计算宽限窗口；`/streaming` 已有 streaming/attachable/sessionStatus/graceRemainingMs 同源字段；补 `streamDisconnectGrace` 与 `autoAttachRunningStream` 测试。真机 E2E 发现并修复：切换会话异步窗口内 `useWaitState` 旧会话 `status` 泄漏，且 ChatArea 在 `switching=true` 时仍触发 auto-attach —— 会把刚离开的旧会话重新接入（抵消 30s 宽限），并对新会话发起 `ATTACH_NO_ACTIVE_RUN` 404 污染错误态；现按 sessionId 过滤运行态、`switching` 期间禁止 auto-attach，并补 `useWaitState` 单测与 E2E 断言 |
| T3 预期中止分类/timer/span | 完成（复核+补测） | 既有 #2736/#2738/#2740/#2742；新增 `app/tests/infra/fetchInterceptorAbort.test.ts`（`liri:system-abort` → canceled 不 warn；真实读错误保留 error+warn） |
| T4 前端过期请求/错误收敛 | 完成（补测） | 既有 #2739/#2746；新增 `syncProjectFiles.test.ts`（in-flight 去重/切会话丢弃/abort 静默/真实错误单次上报）、`projectArtifactService.abort.test.ts`（8s 超时+外部取消）、`projectSyncScope.test.ts`（不随 messageCount 放大刷新） |
| T5 Vite watcher | 完成（真实 watcher 冒烟） | 复核确认 Vite 7/chokidar 3 使用 `{dot:true}`，原 `**/*.tmpdir/**` 已可覆盖点开头 `.xxx.tmpdir`；改为真实 Vite middlewareMode watcher 冒烟测试（临时目录正/负对照，不依赖未声明 picomatch），并补 `setup.ts` 的 node 环境兼容（`20b6e36aa` + 后续修复提交） |
| T6 长会话清洗/慢查询 | 完成 | 既有 #2743/#2744；新增 FileRegistry 聚合统计测试并修复 `computeStats` 未沿用 `listFiles` 筛选条件的问题；QueryLogStore 500 条聚合测试 <200ms（`1fd0c9c46`） |
| T7 可观测与门禁 | 完成（vite 崩溃为 dev 辅助） | 新增 `packages/infra/src/monitoring/metrics/SessionStabilityMetrics.ts`，复用 `MetricsService`：`session_abort_total{reason,user/system}`、`session_mutex_wait_ms`（毫秒桶）、`session_finalize_duration_ms`、`session_attach_recovered_total`、`expected_abort_errors_total`、`session_active_spans_stale`、`session_vite_watch_crash`（dev 门禁辅助计数，非运行时埋点）；接入 abort/mutex/finalize/attach/stale span/`sendApiError` 预期中止误分类边界；`GET /v1/monitor/metrics` 增加 `sessionStability` 快照（`5238474b9` + 后续修复提交） |
| T8 daemon 重建/验收 | 完成（源码重启 + 隔离真机长流 E2E + 只读回放） | 期间源码 daemon 曾为 `pid=24652`；隔离 E2E 时临时停用户 daemon、用临时 `LIRI_HOME` 在 18990 启动隔离后端，结束后清理隔离进程并恢复用户 daemon `pid=24788`（`bun run src/main.ts daemon`，app 目录）。恢复后曾短暂为 `degraded`（仅 memory warning，RSS ~1.13GB/阈值 1GB；system/session-kernel/event-log ok），稳定后 `/v1/health/report` 返回 `healthy`（memory ok）；`/v1/diagnostics.buildCommit=2d82e171c`、`/v1/monitor/metrics.sessionStability` 已返回（新代码已加载）、`session_my6pksam3f71d141f2` 为 `streaming=false`/`attachable=false`/`status=idle`。新增 Playwright `e2e/session-stability.spec.ts` 真机 4/4 通过；`session_my6pk` 只读回放 22,403 事件 seq 连续、查询前后 `updatedAt` 不变；Playwright `e2e/session-remediation.spec.ts` 既有 smoke 1 passed |

> 说明：`/v1/monitor/metrics` 的 `sessionStability` 新字段在重启前不存在，是“新代码已加载”的直接证据；`buildCommit` 在源码运行模式下由 `git rev-parse` 动态解析，单看 commit 号不能证明加载，需结合接口字段与重启进程时间。

## 3. 验证记录

- `cd app && bun run typecheck`：通过。
- `cd client && bun run typecheck`：通过。
- `cd app && bun run lint:arch`：0 error / 0 warning。
- `cd app && bun run lint:infra`：通过（R1–R47 无未登记违规）。
- 后端回归合集（stability + orchestrator + streamSetup/Resume/Attempt + Finalize + AI abort + Query abort + FetchInterceptor + error abort + http handler tests）：**327 pass / 0 fail（59 files）**。
- 前端全量：`cd client && bun run test` → **572 files / 3106 tests pass**（含真实 Vite watcher 冒烟及本轮新增竞态回归测试）；`cd client && bun run typecheck` 通过。
- Playwright smoke：`cd client && bun run test:e2e -- e2e/session-remediation.spec.ts` → **1 passed**（最终 daemon 重启后复跑）。
- 真机长流 E2E（隔离环境，未触碰用户会话数据）：`STABILITY_E2E=1 E2E_BACKEND_URL=http://127.0.0.1:18990 bun run test:e2e -- e2e/session-stability.spec.ts` → **4 passed（2.0m）**：① `[LONG]` 65s 长流中刷新页面，不手动接入，自动 attach 追平并完成 `LONG_OK`（无中断/空回复）；② 切会话离开 5s 返回，自动 attach 追平 `SWITCH5_OK`；③ 切会话离开 35s（>30s 宽限）后端 `request/end=aborted` 安全收尾、无空 error 气泡/SimpleMutex，立即重试 `RETRY_OK` <5s；④ 显式停止后立即重试 `QUICK_OK` <5s。隔离后端使用临时 `LIRI_HOME` + 本地脚本化 SSE LLM 替身（标记与行为见 spec 注释），结束后已停止隔离后端/替身/独立 Vite 并恢复用户 daemon。
- `session_my6pk` 只读事件回放审计：分页拉取 `session_my6pksam3f71d141f2` 全量 **22,403** 条事件（tailSeq=22403），seq 1..22403 连续、无重复/缺失；`request/end` 1269（success 1262 / aborted 2 / error 5 历史）、`turn/end` 47（completed 28 / system_aborted 4 / approval_expired 1 / environment_blocked 2 / superseded_by_user_input 1 / 未标注 10）、error 类型事件 0；查询前后 `updatedAt` 一致（未改写用户数据）。
- 全量 Playwright E2E：`cd client && bun run test:e2e` → **16 passed / 5 skipped**（`session-stability.spec.ts` 默认跳过）；并发压测 `--repeat-each=2` → **32 passed / 10 skipped**。排查并修复：`session-lazy-blocks.spec.ts` 点击会话行后未等异步切换完成，误点旧会话的“加载更早过程”按钮导致目标 blocks 响应 20s 超时（现按 `#session-item-<id>` 选择并等主标题切换）；`task-center.spec.ts` 应用初始化等待从 10s 对齐到 20s（trace 实证并发冷启动时 phase3 `/v1/sessions` 请求可能超过 10s）。
- 稳定性指标端点：最终重启后 `GET /v1/monitor/metrics` → `sessionStability: { abortByReason:{}, mutexWaitMs:null, finalizeDurationMs:null, attachRecoveredTotal:0, expectedAbortErrorsTotal:0, activeSpansStale:0, viteWatchCrash:0 }`。
- 审查修复（fresh-context reviewer）：Critical「有界取锁失败/超时不清理 controller」→ controller 清理收敛到 `finalizeStreamFlow` 的 finally（`releaseStreamOwnership` 之后）并为失败路径补测试；Important「正常收尾先删 controller 后释锁」→ 移除 `_finalizeStreamMessage` 提前删除；「attach 只清登记未取消旧定时器」→ `GracefulDetachController.notifyAttached` 取消定时器，订阅者离开后由 `tryDetach` 重新计宽限并补回归；「Vite 匹配语义误判」→ 改为真实 Vite/chokidar watcher 冒烟；「预期中止门禁无生产接线 / reason 无法区分用户停止」→ `sendApiError` 误分类边界埋点、`abortSessionStream(..., 'user')` 分维；「毫秒指标落入秒桶」→ MetricsService 支持自定义桶并给 `*_ms` 传毫秒桶。`session_vite_watch_crash` 明确为 dev 门禁辅助计数（非运行时埋点，dev 门禁以真实 watcher 冒烟为准）。

## 4. 已知限制与后续验收

1. **T8 真机长流 E2E（已补齐，隔离环境）**：通过临时 `LIRI_HOME` + 临时占用 18990 的隔离后端 + 本地脚本化 SSE LLM 替身完成刷新/切会话 5s/35s/显式停止/重试闭环，未触碰用户会话数据；完成后恢复用户 daemon 并清理隔离进程。E2E spec 默认跳过（`STABILITY_E2E=1` 才执行，避免 CI 无替身时误跑）；标记与延迟约定见 `client/e2e/session-stability.spec.ts` 注释。复现命令：
   - `cd app && bun test tests/session/stability tests/chat/orchestrator tests/ai/BaseAIProvider.test.ts tests/infra/fetchInterceptorAbort.test.ts`
   - `cd client && bun run test`
   - 隔离后端 + 替身就绪后：`cd client && STABILITY_E2E=1 E2E_BACKEND_URL=http://127.0.0.1:18990 bun run test:e2e -- e2e/session-stability.spec.ts`
2. **`lint:consts` 存量红（与本次无关）**：当前 `lint:consts` 因其它任务新增的 `packages/mcp-http`、`packages/media-mcp/src/httpServer.ts`、`packages/office-mcp/src/httpServer.ts` 中 `127.0.0.1`/`localhost` 字面量使棘轮计数超过基线（13→16 / 13→14）；本次新增常量已通过 `lint:consts-bare`。未修改这些无关文件，避免与并行任务冲突。
3. **`session_my6pk` 历史事件回放（只读完成）**：已只读拉取全量 22,403 事件并校验 seq 连续、无重复/缺失与收尾分布，查询前后 `updatedAt` 不变；未对用户会话数据做任何重放写入/改写。历史 `request/end=error` 5 条与 `system_aborted` 等属于修复前基线，修复后新指标已可查询（`sessionStability`）。
4. **恢复后用户 daemon 健康状态说明**：隔离 E2E 后重新启动用户 daemon（`pid=24788`），只读回放全量事件后曾短暂出现 memory warning（RSS ~1.13GB 略高于 1GB 阈值，system/session-kernel/event-log 均为 ok），随后稳定为 `/v1/health/report = healthy`（memory ok）；该波动与整改前基线同类，未阻断会话读取/回放/E2E。
5. **全量 E2E 并发内存峰值观察（已专项优化，2026-12-31）**：6 workers 并发执行轨迹/懒加载等重历史会话用例时，后端 RSS 曾升至 ~2.5GB，并出现一次 `/v1/sessions` 请求 10s 未返回（trace 实证，已用 20s 应用就绪预算消除用例误报）；并发结束后回落至 ~974MB / healthy。随后已完成专项优化（见 `.trae/specs/session-rss-spike-optimization-20261231.md`）：`/stats` 等 identity 读取改用轻量 observation meta、`/observation` 客户端走 `?meta=1`、legacy 事件计数不建快照、EventLog 快照预算与 kernel 缓存加入字节上限。实测 `/stats` 压测峰值 3085MB→1067MB（20.6s→0.14s）、`/observation` 峰值 2896MB→1029MB（11s→52ms）。

## 5. 验收矩阵对应

- 刷新/SSE 断连/切会话：detach + 前端 auto-attach（visibility/SSE reconnect/switch）+ 服务端 30s 宽限与 attach 成功清除倒计时；单测/全量前端通过，真机 E2E（>60s 刷新、切走 5s/35s、显式停止、立即重试）4/4 通过。
- 中止后立即重试：有界等待 1s，旧 finalize 完成后快速成功；仍占用则 1s 内可读提示，不再等 30s（`abort-chain.test.ts`）。
- 收尾顺序/异常 append：`request/end → turn/end → release`；append 抛错仍释放锁/治理（`abort-finalize-order.test.ts`）。
- 预期中止观测：`handleError` 不入 error 统计、`expected_abort_errors_total` 期望 0（`sendApiError` 误分类边界可命中）、FetchInterceptor canceled、span 无泄漏回归。
- 长会话/慢查询：清洗同形态去重；FileRegistry 单条条件聚合；QueryLogStore 500 条聚合 <200ms 且筛选联动。
- 开发环境：真实 Vite watcher 冒烟验证点开头 `.xxx.tmpdir` 文件不触发 add 事件（`client/src/tests/viteWatchIgnore.test.ts`），普通业务文件仍正常触发。
- 前端旧请求：切/删会话后旧响应丢弃、abort/404 静默、真实错误单次上报（32 client tests + 全量通过）。
