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
| T2 attach/自动接回/宽限协议 | 完成 | `070d8c71b`；ChatArea 新增 `visibilitychange` 回前台 `nudgeRuntimeProbe`；attach 成功取消失效宽限定时器并重新计算宽限窗口；`/streaming` 已有 streaming/attachable/sessionStatus/graceRemainingMs 同源字段；补 `streamDisconnectGrace` 与 `autoAttachRunningStream` 测试 |
| T3 预期中止分类/timer/span | 完成（复核+补测） | 既有 #2736/#2738/#2740/#2742；新增 `app/tests/infra/fetchInterceptorAbort.test.ts`（`liri:system-abort` → canceled 不 warn；真实读错误保留 error+warn） |
| T4 前端过期请求/错误收敛 | 完成（补测） | 既有 #2739/#2746；新增 `syncProjectFiles.test.ts`（in-flight 去重/切会话丢弃/abort 静默/真实错误单次上报）、`projectArtifactService.abort.test.ts`（8s 超时+外部取消）、`projectSyncScope.test.ts`（不随 messageCount 放大刷新） |
| T5 Vite watcher | 完成（真实 watcher 冒烟） | 复核确认 Vite 7/chokidar 3 使用 `{dot:true}`，原 `**/*.tmpdir/**` 已可覆盖点开头 `.xxx.tmpdir`；改为真实 Vite middlewareMode watcher 冒烟测试（临时目录正/负对照，不依赖未声明 picomatch），并补 `setup.ts` 的 node 环境兼容（`20b6e36aa` + 后续修复提交） |
| T6 长会话清洗/慢查询 | 完成 | 既有 #2743/#2744；新增 FileRegistry 聚合统计测试并修复 `computeStats` 未沿用 `listFiles` 筛选条件的问题；QueryLogStore 500 条聚合测试 <200ms（`1fd0c9c46`） |
| T7 可观测与门禁 | 完成（vite 崩溃为 dev 辅助） | 新增 `packages/infra/src/monitoring/metrics/SessionStabilityMetrics.ts`，复用 `MetricsService`：`session_abort_total{reason,user/system}`、`session_mutex_wait_ms`（毫秒桶）、`session_finalize_duration_ms`、`session_attach_recovered_total`、`expected_abort_errors_total`、`session_active_spans_stale`、`session_vite_watch_crash`（dev 门禁辅助计数，非运行时埋点）；接入 abort/mutex/finalize/attach/stale span/`sendApiError` 预期中止误分类边界；`GET /v1/monitor/metrics` 增加 `sessionStability` 快照（`5238474b9` + 后续修复提交） |
| T8 daemon 重建/验收 | 部分完成（源码重启+基础验收） | 停旧 `pid=10100`→`pid=52988`，最终修复后再次重启为 `pid=24652`（`bun run src/main.ts daemon`，app 目录）；`/v1/health/report` 返回 `healthy`（RSS ~968MB，低于阈值）、`/v1/diagnostics` buildCommit 动态解析当前 HEAD、`/v1/monitor/metrics.sessionStability` 已返回（证明加载了新代码）、`session_my6pk` 当前 `streaming=false`/`sessionStatus=idle`；Playwright `e2e/session-remediation.spec.ts` 最终重启后 1 passed |

> 说明：`/v1/monitor/metrics` 的 `sessionStability` 新字段在重启前不存在，是“新代码已加载”的直接证据；`buildCommit` 在源码运行模式下由 `git rev-parse` 动态解析，单看 commit 号不能证明加载，需结合接口字段与重启进程时间。

## 3. 验证记录

- `cd app && bun run typecheck`：通过。
- `cd client && bun run typecheck`：通过。
- `cd app && bun run lint:arch`：0 error / 0 warning。
- `cd app && bun run lint:infra`：通过（R1–R47 无未登记违规）。
- 后端回归合集（stability + orchestrator + streamSetup/Resume/Attempt + Finalize + AI abort + Query abort + FetchInterceptor + error abort + http handler tests）：**327 pass / 0 fail（59 files）**。
- 前端全量：`cd client && bun run test` → **572 files / 3104 tests pass**（含真实 Vite watcher 冒烟）。
- Playwright smoke：`cd client && bun run test:e2e -- e2e/session-remediation.spec.ts` → **1 passed**（最终 daemon 重启后复跑）。
- 稳定性指标端点：最终重启后 `GET /v1/monitor/metrics` → `sessionStability: { abortByReason:{}, mutexWaitMs:null, finalizeDurationMs:null, attachRecoveredTotal:0, expectedAbortErrorsTotal:0, activeSpansStale:0, viteWatchCrash:0 }`。
- 审查修复（fresh-context reviewer）：Critical「有界取锁失败/超时不清理 controller」→ controller 清理收敛到 `finalizeStreamFlow` 的 finally（`releaseStreamOwnership` 之后）并为失败路径补测试；Important「正常收尾先删 controller 后释锁」→ 移除 `_finalizeStreamMessage` 提前删除；「attach 只清登记未取消旧定时器」→ `GracefulDetachController.notifyAttached` 取消定时器，订阅者离开后由 `tryDetach` 重新计宽限并补回归；「Vite 匹配语义误判」→ 改为真实 Vite/chokidar watcher 冒烟；「预期中止门禁无生产接线 / reason 无法区分用户停止」→ `sendApiError` 误分类边界埋点、`abortSessionStream(..., 'user')` 分维；「毫秒指标落入秒桶」→ MetricsService 支持自定义桶并给 `*_ms` 传毫秒桶。`session_vite_watch_crash` 明确为 dev 门禁辅助计数（非运行时埋点，dev 门禁以真实 watcher 冒烟为准）。

## 4. 已知限制与后续验收

1. **T8 真机长流 E2E 未跑**：需要真实模型长工具轮/页面刷新/断网/切会话离开 5s/35s/显式停止/中止后立即重试。当前环境虽有 daemon 与 Vite（1420），但未执行真实 LLM 长任务以避免改动用户会话数据；验收命令：
   - 后端：`cd app && bun test tests/session/stability tests/chat/orchestrator tests/ai/BaseAIProvider.test.ts tests/infra/fetchInterceptorAbort.test.ts`
   - 前端：`cd client && bun run test`
   - E2E：`cd client && bun run test:e2e`（需真实后端+前端；长流场景建议在隔离数据目录/临时会话中运行）
2. **`lint:consts` 存量红（与本次无关）**：当前 `lint:consts` 因其它任务新增的 `packages/mcp-http`、`packages/media-mcp/src/httpServer.ts`、`packages/office-mcp/src/httpServer.ts` 中 `127.0.0.1`/`localhost` 字面量使棘轮计数超过基线（13→16 / 13→14）；本次新增常量已通过 `lint:consts-bare`。未修改这些无关文件，避免与并行任务冲突。
3. **`session_my6pk` 历史事件回放**：未对用户会话数据做重放/改写；历史样本仍在 `%USERPROFILE%\.pyapp\data`，其历史错误属于修复前基线，修复后指标已可查询（`sessionStability`）。

## 5. 验收矩阵对应

- 刷新/SSE 断连/切会话：detach + 前端 auto-attach（visibility/SSE reconnect/switch）+ 服务端 30s 宽限与 attach 成功清除倒计时；单测/全量前端通过。
- 中止后立即重试：有界等待 1s，旧 finalize 完成后快速成功；仍占用则 1s 内可读提示，不再等 30s（`abort-chain.test.ts`）。
- 收尾顺序/异常 append：`request/end → turn/end → release`；append 抛错仍释放锁/治理（`abort-finalize-order.test.ts`）。
- 预期中止观测：`handleError` 不入 error 统计、`expected_abort_errors_total` 期望 0（`sendApiError` 误分类边界可命中）、FetchInterceptor canceled、span 无泄漏回归。
- 长会话/慢查询：清洗同形态去重；FileRegistry 单条条件聚合；QueryLogStore 500 条聚合 <200ms 且筛选联动。
- 开发环境：真实 Vite watcher 冒烟验证点开头 `.xxx.tmpdir` 文件不触发 add 事件（`client/src/tests/viteWatchIgnore.test.ts`），普通业务文件仍正常触发。
- 前端旧请求：切/删会话后旧响应丢弃、abort/404 静默、真实错误单次上报（32 client tests + 全量通过）。
