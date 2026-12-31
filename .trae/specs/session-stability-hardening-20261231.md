# 会话稳定性整改方案（2026-12-31）Implementation Plan

> **状态**：✅ 方案已确认（2026-12-31 按建议固化 D1–D3；待按 T0–T8 全面实施，尚未修改源码）
> **来源**：`session_my6pksam3f71d141f2`（46 turns / 755 消息 / 约 63M tokens）及同进程运行日志
> **日期**：2026-12-31
> **范围**：后端会话流所有权/中止/收尾、SSE attach/宽限期、前端会话切换与过期请求、可观测性分类、Vite dev watcher、长会话压缩与慢查询
> **原则**：会话稳定性第一；先根因、再最小闭环、再全链路加固；不绕过唯一事实源/唯一入口。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 消除会话“中断—重试—再失败”的链路，使流式会话在页面刷新/SSE 断连/切会话/中止/重试/异常收尾下始终可恢复、可观测、锁与事件顺序一致，并把稳定性门禁固化到测试与运行指标中。

**Architecture:** 后端以每次流式执行为唯一所有权单元，建立 `running → detached → aborting → finalizing → ended` 的单一生命周期：中止/断连只触发一次幂等收尾，muter/governor 在 `request/end`、`turn/end` 落盘完成后才释放；前端把“切换/刷新 = 解除本地订阅 + 自动 attach 追平”做成唯一协议，显式停止才 abort；观测层统一预期中止分类；开发环境消除 Vite watcher EBUSY；长会话侧治理压缩、事件污染与慢查询。

**Tech Stack:** TypeScript、Bun、Node HTTP/SSE、AsyncGenerator、SimpleMutex、Zustand/React 19、bun:test / vitest / Playwright（真机 E2E）。

**Spec:** 本文档；关联设计文档：`.trae/specs/session-module-root-cause-remediation-20261221.md`、`.trae/specs/stream-attach-grace.md`、`.trae/specs/stream-attach.md`、`.trae/specs/system-abort-reason-hardening.md`

## Global Constraints

- 不新增 npm 依赖；优先复用现有 `SimpleMutex`、`streamAttachHub`、`resourceGovernor`、`EventLogStorage`、`OTelTracing`、`handleError`。
- 生产代码零 Mock（CS04）；不绕过 Logger.ts / handleError() / environment/paths.ts 唯一入口；状态判断用共享枚举/类型，不做散落字符串匹配（CS02）。
- 单文件 ≤ 2000 行（R04-001）；大文件拆分随任务进行，不另开纯重构任务；不破坏既有 HTTP/SSE 字段和工具契约（仅向后兼容扩展）。
- 任何改动必须满足既有契约 `.trae/rules/execution-contract.md` 与 `INV-EC-*`；不改用户会话数据；测试使用隔离目录/测试替身。
- 预期中止（`AbortError` / `liri:system-abort` / `EXPECTED_ABORT`）不得计入错误率、不得打 error 级/不得触发告警；真实错误必须保留可定位日志。
- 先写失败测试再修复；每个任务自包含可验证、可独立提交；不在同一提交混多个不相关任务。

## Review Focus

1. **中止与重试交错**：旧流 finalize 尚未写完 `turn/end`，新消息已 acquire 锁并写 `turn/start`；期望事件严格按旧 `turn/end` → 新 `turn/start` 串行，且旧锁在有限时间内释放。
2. **页面刷新/SSE 断连**：刷新后 30s 内没有重新 attach，或切换会话离开 >30s；期望自动 attach 追平（或明确后台继续/安全收尾），不出现“操作完成却空回复/30s SimpleMutex 超时”。
3. **中止后锁/控制器状态**：abort 触发后 `isSessionStreaming`、`isLocked()`、`streaming/attachable` 三者一致；下一条消息要么快速成功，要么得到可读的“停止中/上一轮生成中”提示，绝不等满 30s 才抛底层错误。
4. **前端过期请求**：切会话/删会话/网络抖动后，旧 `syncProjectFiles`/`QueuedInputsBar`/read-state 请求不得覆盖新会话状态，也不得 toastError + UNHANDLED_ERROR 双上报。
5. **长会话/开发环境**：长会话压缩/历史清洗不反复污染/不超窗；编辑前端触发 `.tmpdir` 不使 Vite watch 崩溃；慢查询不阻塞事件循环。

---

## 一、排查结论（为什么 session_my6pk 大量中断）

### 1.1 现象量化

- 会话共 46 个 turn，11 个非正常收尾：4 个 `system_aborted`（21:27:01、22:22:33、23:33:40、23:55:44Z）、6 个 `canceled`、1 个 `approval_expired`；
- 2 次 `SimpleMutex: acquire timeout after 30000ms` 并产生 `contentLength=0`、`finishReason=error` 的空回复（22:21:42、23:54:29）；
- 755 条消息、约 63.26M tokens、单轮曾持续 14.5 分钟；RSS 多次 2.4–2.77GB、出现 memory pressure/Event Loop 滞后。

### 1.2 根因链（多因叠加，不是单点）

| 层 | 根因 | 证据 | 对应 issue |
|---|---|---|---|
| A 构建 | 运行 daemon 为 `e605312e1`（14:57Z 启动），不含 21:47Z 的 #2701 修复；切会话仍直接 abort 在飞流 | 21:27:01 SSE 断开后 43ms 即 system_aborted + 切换；23:33:38 断开、23:33:40 abort + 切换 | #2701（已修复源码，需重建/重启 daemon）；本次说明 |
| B 断连/宽限 | 页面刷新/关闭/SSE 断开后前端不自动 attach；30s attach 宽限到期后服务端中止本轮 | 22:20:32→22:21:02；23:52:22→23:52:53；`attach 宽限期结束且无人接入，中止本轮` | #2748 |
| C 中止收尾 | abort 路径只清 controller、不保证内层 generator finalize/锁释放；流式获取锁缺快速失败；用户下一次“请继续”等满 30s 超时 | 22:21:12 获取锁→22:21:42 timeout→空 error；23:53:59 获取锁→23:54:29 timeout | #2745 |
| D 收尾顺序 | `finalizeStreamFlow` 在 `request/end` / `turn/end(canceled)` 落盘前就 `releaseStreamOwnership`，下一轮可并发写事件 | 代码审查（`streamMessageFinalize.ts:101-186`）；事件队列只串行单次 append | #2750 |
| E 分类/观测 | 预期中止仍记 `reasoning_error`、provider span `llm.chat_stream` 泄漏、FetchInterceptor 仍 warn、生产 trace 写入不完整 | 21:27、22:21、23:33、23:55 日志；staleActiveSpans 80min+ | #2740 / #2738 / #2742 |
| F 开发环境 | Vite FSWatcher 监听原子写 `.tmpdir` 触发 Windows EBUSY，dev server 崩溃/重启造成 SSE 断连风险 | `logs/client-restart-20261230-225758.err.log`；`vite.config.ts` 仅忽略 `src-tauri` | #2749（已提交，后续验证修复） |
| G 长会话/前端请求 | 历史存在 11 对相邻纯文本 assistant 每轮重复清洗；SQLite 同步慢查询；前端旧请求无取消导致失败上报 | `compaction:历史污染清洗` 7 次；慢查询 214/396ms；syncProjectFiles/QueuedInputsBar 错误 | #2743 / #2744 / #2739 / #2746 |

### 1.3 结论

- **直接触发**：长工具轮（2–14 分钟）+ 切会话/页面刷新/SSE 断开；旧构建 #2701 缺失时切会话立即 abort，否则 30s attach 宽限到期 abort；
- **把“一次中断”放大成“连续中断”**：中止后锁未及时释放 → 下一次消息 30s 超时/空 error → 用户继续重试 → 再次撞上收尾竞态/宽限；形成会话反复“断了又断”；
- **次生放大**：收尾早释锁的事件顺序风险、预期中止错误分类/span 泄漏、Vite dev server 崩溃、长会话压缩/内存/慢查询使长轮更易被离开/卡住。

---

## 二、目标 / 非目标

### 2.1 目标

1. **中止闭环**：任意 abort/断连/切会话，`mutex`、`governor`、abort controller、timer、span 在一个幂等收尾路径内确定释放；旧轮事件落盘完成后才允许下一轮进入。
2. **可恢复**：页面刷新/SSE 断连后前端在进入会话/恢复连接时自动 attach 运行中的流；30s 宽限只用于“无人查看的孤儿”，不误杀有用户等待的长任务；显式停止才中止。
3. **可诊断**：预期中止不计错误、不刷超时/span 泄漏；真实故障有稳定 failureKind/code/metrics；任意中断可由事件时序重现。
4. **零重复失败**：中断后下一条消息不会等 30s 才报 SimpleMutex；快速得到可读状态或立即恢复生成。
5. **测试固化**：刷新/断连/切换/abort/重试/快慢工具/长会话场景进入自动化回归/真机 E2E。

### 2.2 非目标

- 不重写整个 ChatManager/事件系统；不改变对外 SSE/HTTP 字段语义（仅增加可选字段/内部状态）。
- 不新增“无限后台运行”：宽限期可配置，无人查看的孤儿仍需收尾；但不因短暂切换/刷新误杀。
- 不处理与稳定性无关的新功能（语音/虚拟人/office 等）；不替代既有 `session-module-root-cause-remediation-20261221` 的大规模重构，而是在其之上收敛当前暴露的稳定性问题。
- 不通过隐藏错误/删日志来“消除告警”。

---

## 三、总体设计（五条硬不变量）

### I1 单一流执行生命周期（后端）

新增/收敛每次流式执行的显式所有权状态（不新增全局持久状态，仅内存对象）：

```
PREPARING → RUNNING → { DETACHED | ABORTING } → FINALIZING → ENDED
```

- **唯一 abort 入口**：`abortSessionStream` 标记本次执行 `ABORTING`，幂等；不再只清 controller 就丢状态。
- **唯一 finalize 入口**：`finalizeStreamFlow` 完成 `request/end`、`turn/end` 兜底写入/checkpoint/span 后，才 `releaseStreamOwnership(mutex, governor)`；任何异常/超时路径通过最外层 `try/finally` 必达（不能因 append 失败跳过释放，但释放必须在 finalize 事件尝试之后）。
- **禁止`.return()` 遗弃**：`ChatOrchestrator.streamMessage` 关闭内层 generator 必须可等待/有界（当前 fire-and-forget 改为受控 promise + 超时后仍释放/记录；finalize 状态可追踪）。
- **状态一致**：`isSessionStreaming`、`mutex.isLocked()`、`/streaming` 的 `streaming/attachable/sessionStatus` 由同一运行状态派生；abort 后新消息要么等旧 finalize 完成后快速成功，要么立即收到“上一轮正在收尾/已停止”的明确错误，不等 30s 超时。

### I2 断连/刷新/切会话 = detach + 自动 attach（前后端协议）

- 明确“本地 detach ≠ 用户停止”；**只有显式 stop/删除会话/宽限期无人 attach** 才 abort。
- 前端在任何进入会话/页面加载/SSE 重连/切回会话路径，调用既有 `GET /v1/sessions/:id/streaming`；若 `streaming && attachable` 自动 `attachSessionStream(id)`；重连失败给出可操作 UI 并可重试。
- 宽限期保留（默认 30s，可由 `LIRI_CLIENT_DISCONNECT_GRACE_MS` 配置）；宽限内无人 attach 才 abort；切会话/切回同一会话不触发立即 abort（运行 daemon 必须包含 #2701）。
- `streamAttachHub` 帧保留/去重/序号边界复用现有实现，不重复造流。

### I3 前端请求作用域/错误分类

- 所有会话相关读取/轮询（`syncProjectFiles`、`QueuedInputsBar`、read-state）带 AbortSignal 或请求代次；切会话/删除/卸载取消旧请求，过期响应丢弃。
- 404/abort/会话切换引起的失败不 toast、不上报 UNHANDLED_ERROR；真实网络/服务错误只报一次并保留可定位信息。
- 统一 `sessionFailureKind`（aborted/canceled/not_found/network/permission/tool_error），避免在 UI 层把 abort 当 unknown 错误。

### I4 预期中止分类与观测

- `handleError` 是唯一 expected-abort 收口；`ReActLoop`/provider/FetchInterceptor/OTel 统一判定 `isAbortReason`/`EXPECTED_ABORT`：
  - 不记 `reasoning_error`/error 统计/告警；
  - provider 读取 timer 在 abort/异常时必清；span 在 abort 时 end 并标注 canceled；
  - `FetchInterceptor` 流式分支与 fetch 中止统一按 canceled 处理；
  - OTel `activeSpans` 在 abort/异常/正常完成均不泄漏；`llm.chat_stream`/`coreapi.chatStream` 纳入同一个测试断言。
- 日志噪声项按真/假信号重新分级（socket timeout/ENOENT/缓存未命中/慢查询等），真实故障保留。

### I5 长会话与开发环境稳定性

- 历史污染清洗只做一次持久化修复/降频，避免每轮合并/warn/重复事件；压缩 token 口径与降级策略维持单调收益；
- `FileRegistry.computeStats`/`QueryLogStore.getToolStats` 改为聚合优化/索引/缓存，避免同步 200–400ms 阻塞；
- Vite `server.watch.ignored` 覆盖 `**/*.tmpdir/**` 等编辑器原子写临时目录（或把临时目录移出监听树）；
- 长会话心率/内存压力与事件循环滞后纳入稳定性指标，不在活跃会话中让后台压缩/统计阻塞关键流。

---

## 四、文件结构与任务分解

### 主要文件职责

- `app/src/chat/orchestrator/streamMessageFinalize.ts`：流收尾顺序、事件补齐、资源释放唯一入口
- `app/src/chat/manager/streamAbort.ts` / `app/src/chat/orchestrator/streamMessageOwnership.ts`：中止/所有权状态
- `app/src/chat/attempt/stepAttempt.ts`：流式互斥锁获取/释放、快速失败/等待策略
- `app/src/chat/orchestrator/ChatOrchestrator.ts`：消费方关闭、watchdog、内层 generator 关闭
- `app/src/infrastructure/http/handlers/chatStreamingHandlers.ts` / `streamDisconnectGrace.ts`：SSE detach/宽限/abort 链
- `app/src/chat/services/SessionLifecycleManager.ts`：切换不 abort（#2701，已验证源码；运行构建需重启）
- `client/src/stores/root-store/sessionSlice.ts` / `client/src/stores/chat/chat-message-actions.ts` / `chatCoordinator.ts`：切换/detach/自动 attach
- `packages/query/src/query/ReActLoop.ts`、`app/src/ai/providers/baseProviderStreamBase.ts`、`baseProviderHttpBase.ts`、`packages/infra/src/trace-recording/interceptor/FetchInterceptor.ts`、`packages/infra/src/monitoring/otel/OTelTracing.ts`：中止分类/span/timer
- `client/src/stores/chat/chat-file.slice.ts`、`client/src/components/ChatArea/QueuedInputsBar.tsx`、`client/src/services/projectArtifactService.ts`：前端过期请求
- `client/vite.config.ts`、Workbench 原子写路径：dev watcher 稳定性
- 新增/扩展测试：`app/tests/...`、`client/src/**/__tests__`、`e2e`/真机脚本

### Task 0（基线）：复现与硬门槛（P0 前置）

**Files:** 读现有测试/E2E helper；新增 `app/tests/session/stability/abort-chain.test.ts`（如无对应目录则按仓库现有测试结构放）。

- [ ] 记录基线：`session_my6pk` 事件文件、`logs/client-restart-*`、当前 daemon buildCommit；确认 daemon 已重建以包含 #2701。
- [ ] 写失败测试（或可复现脚本）：模拟 SSE 断开→宽限超时 abort→立即发送下一轮，断言不出现 30s SimpleMutex、无空 error fallback、事件顺序正确。
- [ ] 固化验收命令：相关 `bun test` / client vitest / `lint:arch` / `lint:infra`（按仓库实际脚本）。
- [ ] 记录“修复前”失败证据，提交基线文档/测试骨架。

### Task 1（P0）：收尾顺序与互斥锁/资源唯一释放（#2750 / #2745）

**Files:**
- Modify: `app/src/chat/orchestrator/streamMessageFinalize.ts`
- Modify: `app/src/chat/orchestrator/streamMessageOwnership.ts`（如需状态/接口）
- Modify: `app/src/chat/manager/streamAbort.ts`
- Modify: `app/src/chat/orchestrator/ChatOrchestrator.ts`
- Modify: `app/src/chat/attempt/stepAttempt.ts`
- Test: `app/tests/session/stability/abort-finalize-order.test.ts`（或对应现有测试目录）

**Interfaces:**
- Produces: `finalizeStreamFlow(params)` 保证：事件收尾（`request/end`、`turn/end`）完成后才调用 `releaseStreamOwnership`；任何异常仍释放；可被测试注入延迟 append。
- Produces: `StreamOwnership`/run 状态可查询（至少测试可见 `finalizing` 状态或等价 hook）。

- [ ] **Step 1: 写失败测试**：
  - 旧轮 finalize 的 `request/end`/`turn/end` append 延迟；期间启动新轮，断言新轮用同一 session mutex 必须等待/得到明确“收尾中”错误，不能进入写 `turn/start`；
  - 旧轮 abort（`liri:system-abort`）后新轮在合理时间（<2s，非 30s）获得锁并成功（或得到明确快速失败）；
  - 断言事件序列 `turn/start(old) → turn/end(old) → turn/start(new)`；`releaseStreamOwnership` 只调用一次且早于事件落盘视为失败。
- [ ] **Step 2: 运行测试确认失败**（记录当前 `releaseStreamOwnership` 早于事件写入导致断言失败）。
- [ ] **Step 3: 实现最小修复**：
  - 调整 `finalizeStreamFlow` 顺序：先尝试 `request/end` / `turn/end(canceled)`（在内部 try/catch 中，不跳过最终释放），然后 `releaseStreamOwnership`；保留 saveCheckpoint/span 结尾且确保异常也释放；
  - `abortSessionStream` 不再只清 controller 即认为结束；引入/使用幂等 aborting 状态；新请求 quick-check 会话是否 finalizing/held，给出可读错误或等待有界；
  - `ChatOrchestrator.streamMessage` 的内层 generator 关闭改为可追踪 promise（并在 finally/超时路径等待有界后释放），避免 fire-and-forget 遗弃；
  - 流式 `stepAttempt` 获取锁前增加 `mutex.isLocked()` 快速失败/可读提示（复用非流式 P17 口径），不等待 30s 默认超时。
- [ ] **Step 4: 运行新增 + 既有相关测试全绿**（含 abort/正常/异常/工具轮 gate）。
- [ ] **Step 5: 提交**（单一 commit，标注 #2750/#2745）。

### Task 2（P0）：attach/自动接回与宽限协议（#2748）

**Files:**
- Modify: `client/src/stores/root-store/sessionSlice.ts`、`client/src/stores/chat/chat-message-actions.ts`、`client/src/stores/chat/chatCoordinator.ts`
- Modify: `app/src/infrastructure/http/handlers/streamDisconnectGrace.ts` / `chatStreamingHandlers.ts`（仅在确需调整宽限/状态字段时）
- Test: client `detachStream`/switch/refresh tests；E2E 刷新/断连重连

**Interfaces:**
- Produces: `reattachIfRunning(sessionId)`（或复用 `attachSessionStream`）在会话进入/SSE 重连/visibility 恢复路径自动调用；`GET /streaming` 仅作为状态源。
- Consumes: 既有 `/v1/sessions/:id/streaming`、`/attach`、`streamAttachHub`。

- [ ] **Step 1: 写失败测试**：
  - 刷新后进入会话（`streaming=true, attachable=true`）自动 attach 并追平帧/正文；
  - 切走 >30s 后切回：不再仅看到 canceled/空回复；若已宽限中止则显示明确原因并可重试；
  - 显式停止仍立即 abort；多端查看不重复启动/不双写。
- [ ] **Step 2: 实现自动 attach**：
  - 页面初始化/会话加载/`switchChatSession`/SSE 重连统一调用 `reattachIfRunning`，避免只在 switch 路径；
  - 宽限计时与 attach 订阅状态一致，切回在宽限内取消中止；宽限超时 UI 明确提示；
  - 服务端 `sessionStatus`/`streaming`/`attachable` 与实际运行状态同源；必要时补可选字段（向后兼容）。
- [ ] **Step 3: 真机 E2E**（浏览器/Playwright）：刷新、断网重连、切会话离开 5s/35s 两档、显式停止；断言无 30s timeout/空回复。
- [ ] **Step 4: 跑 client/app 相关测试并提交**。

### Task 3（P1）：预期中止分类、timer/span 清理（#2740 / #2742 / #2738 / #2736 回归）

**Files:**
- Modify: `packages/query/src/query/ReActLoop.ts`
- Modify: `app/src/ai/providers/baseProviderStreamBase.ts` / `baseProviderHttpBase.ts`
- Modify: `packages/infra/src/trace-recording/interceptor/FetchInterceptor.ts`
- Modify: `packages/infra/src/monitoring/otel/OTelTracing.ts`（仅在必要时）
- Test: 对应现有测试 + 新 abort 分类测试

- [ ] **Step 1: 写失败测试**：
  - `reasoning` 抛 `liri:system-abort`/AbortError：不出现 `reActLoop:reasoning_error`、不进入 reasoning_error phase、不增加 error 统计、终态 system_aborted/canceled；
  - 读取中 abort：provider 不留下 90s timer/不产生事后超时日志；`llm.chat_stream` span 结束（activeSpans 不增长）；
  - FetchInterceptor 流式 abort：不 warn“SSE reader error”，trace 标 canceled 或按策略跳过不完整记录；真实 read error 仍保留。
- [ ] **Step 2: 实现**：统一 `isAbortReason`/`EXPECTED_ABORT` 判定；catch/finally 确保 `clearTimeout`、`endSpanSafe`、`reader.cancel`/generator return 一致；abort 与真实错误 metrics 分离。
- [ ] **Step 3: 跑既有 + 新测试，检查 30 分钟 stale 模拟/activeSpans 断言**；提交。

### Task 4（P1）：前端过期请求与错误上报收敛（#2739 / #2746）

**Files:**
- Modify: `client/src/stores/chat/chat-file.slice.ts`、`client/src/services/projectArtifactService.ts`、`client/src/components/ChatInspector/ChatInspector.tsx`
- Modify: `client/src/components/ChatArea/QueuedInputsBar.tsx`
- Modify: `client/src/App`/SSE 相关生命周期（如涉及）
- Test: 相关 client 测试 + 新增 abort/stale 断言

- [ ] **Step 1: 写失败测试**：
  - 切会话/删会话/关闭面板后旧 `syncProjectFiles`/`getInputQueue` 请求被取消或返回后丢弃，不 toast、不上报 UNHANDLED_ERROR；
  - 流式期间 messageCount 变化不会每消息触发项目文件全量同步；相同失败只上报一次；
  - 真实网络失败仍给一次可读错误与重试。
- [ ] **Step 2: 实现**：AbortController/请求代次 + in-flight 去重 + 404/abort 静默；`fetchProjectFiles` 统一走 apiHttp 或显式 signal/timeout；轮询在不可见/会话不可用退避。
- [ ] **Step 3: 跑测试并提交**。

### Task 5（P1）：Vite dev watcher / 临时目录（#2749 验证与补强）

**Files:**
- Modify: `client/vite.config.ts`
- Modify/verify: Workbench 原子写临时目录选择（若仍落在 `client/src`）
- Test: Windows Vite watch smoke / 配置单测/文档

- [ ] **Step 1: 检查当前修复状态**（#2749 已提交/可能已由维护者修改）：确认 `server.watch.ignored` 包含 `**/*.tmpdir/**`（以及实际临时文件模式）且不误忽略业务源码。
- [ ] **Step 2: 写验证/冒烟**：在监听目录创建/删除匹配临时目录/文件时 Vite 不退出；或单测断言配置包含忽略模式。
- [ ] **Step 3: 若无修复则实现，跑 dev server 冒烟并提交**。

### Task 6（P2）：历史污染持久化修复与长会话压缩/慢查询（#2743 / #2744 / #2742 相关）

**Files:**
- Modify: `app/src/chat/orchestrator/streamMessageHelpers.ts` / `streamMessageApiMessagesBuild.ts` / 相关持久化路径
- Modify: `packages/query/src/query/QueryLogStore.ts`、`packages/service/src/services/file/FileRegistry.ts`
- Test: 历史清洗幂等/持久化回归；SQL 查询计划/耗时测试（隔离 DB）

- [ ] **Step 1: 写失败测试**：污染历史清洗后再次构建请求不再出现同一批 mergedConsecutiveAssistant（或不再每轮写重复事件）；大表统计查询在索引/缓存后低于阈值；错误注入仍可回退。
- [ ] **Step 2: 实现**：
  - 一次性迁移/写回规范化历史，或按来源修复落盘相邻纯文本 assistant；过渡期同 session 重复 warn 去重/降级并避免重复事件；
  - FileRegistry `computeStats` 合并条件聚合+缓存/索引；QueryLogStore `getToolStats` 覆盖索引/缓存/增量；
- [ ] **Step 3: 跑隔离 DB/长会话回归并提交**。

### Task 7（P1）：稳定性可观测与门禁（贯穿）

**Files:**
- Modify: 现有 metrics/logger/测试门禁；新增稳定性诊断/回归脚本（遵循现有脚本结构）
- Test: 指标/断言测试

- [ ] **Step 1: 定义指标**：`session_abort_total{reason}`、`session_mutex_wait_ms`、`session_finalize_duration_ms`、`session_attach_recovered_total`、`expected_abort_errors_total`（期望 0）、`session_active_spans_stale`（期望 0）、`session_vite_watch_crash`（dev 门禁）。
- [ ] **Step 2: 在关键路径埋点（不含用户正文/敏感数据）**；断言预期中止不增加 error 指标。
- [ ] **Step 3: 将 Task 0–6 的回归测试接入 CI/本地门禁；输出会话稳定性验收报告（session_my6pk 事件回放 + 真机 E2E 结果）**。

### Task 8（发布）：重建 daemon 与端到端验收

- [ ] 重建/重启 Liri daemon 包含 #2701/#2745/#2750/#2748 修复；确认 `/v1/health` 的 buildCommit 为最新。
- [ ] 真机跑「长任务（工具轮 >60s）→ 页面刷新 → 自动 attach 追平 → 不中断；切会话离开 5s/35s → 明确状态；显式停止 → 立即取消；中止后立即发下一轮 → 不出现 30s SimpleMutex/空 error」。
- [ ] 回放 `session_my6pk` 事件/日志，确认不再出现 `reasoning_error`（预期中止）、stale `llm.chat_stream`、Vite EBUSY 崩溃、重复 syncProjectFiles 错误。

---

## 五、验收矩阵

| 场景 | 必须结果 |
|---|---|
| 刷新/SSE 断连（宽限内） | 自动 attach 追平，turn 正常完成，无 system_aborted/空回复 |
| 切会话离开 5s 后回 | 后台继续/自动 attach；不中断 |
| 切会话离开 35s（无订阅/已超宽限） | 明确状态与可重试提示；锁已释放；下一条消息 <2s 得到结果或清晰失败，不 30s 超时 |
| 显式停止 | 立即 abort；controller/mutex/span/timer 清理；不产生 reasoning_error/error alert |
| 中止后立即重试 | 新轮正常开始；事件顺序旧 turn/end → 新 turn/start；不产生重叠 turn |
| 异常/append 失败 | finalize 仍释放锁/governor；不挂死；真实错误可定位 |
| 长会话（500+ 消息） | 无每轮重复历史污染事件/清洗 warn；RSS/tokens 在阈值；统计查询 <200ms |
| 前端旧请求 | 切/删会话后无 toast/UNHANDLED_ERROR；真实网络失败只报一次 |
| 开发环境 | Vite 监听目录出现 `.tmpdir` 临时文件不崩溃；dev server 不重启 |
| 观测 | expected-abort 不计错误；activeSpans/stale span 无泄漏；稳定性指标可查询 |

**验收命令建议（按仓库现有脚本执行）：**

- 后端/单测：`bun test app/tests/session/stability app/tests/...`（以实际测试路径为准）
- 客户端：`pnpm --dir client test` / vitest 指定测试（以现有 scripts 为准）
- 门禁：`bun run lint:arch`、`bun run lint:infra`、相关 `typecheck`
- 真机：Playwright/浏览器（长流、刷新、切会话、停止、重试）+ `logs`/`runtime-health` 检查

---

## 六、风险、回滚与实施顺序

- **P0 先止血**：Task 1（收尾/锁）+ Task 2（自动 attach）+ Task 5（确认 Vite watcher）+ Task 8 的 daemon 重建验证；这些直接解释/消除 `session_my6pk` 的主要中断链。
- **P1 再收敛**：Task 3（中止分类/观测）+ Task 4（前端过期请求）+ Task 7 指标门禁。
- **P2 防复发**：Task 6（长会话/慢查询）+ 扩展压力/故障注入测试。
- 风险：修改 finalize 顺序可能引入长持锁；用有界等待/快速失败/测试注入延迟缓解；宽限/自动 attach 可能增加后台运行资源占用，保持可配置与显式停止；任何日志降级不得隐藏真实错误。
- 回滚：按任务独立 commit；保留既有 `LIRI_CLIENT_DISCONNECT_GRACE_MS` 可配置开关与功能关闭方式；事件/HTTP 字段向后兼容。
### 已确认决策（2026-12-31 按建议固化）

- [x] **D1 宽限默认策略**：保持默认 30s，保留 `LIRI_CLIENT_DISCONNECT_GRACE_MS` 可配置；不改为无限后台；宽限期满无人 attach 仍安全中止孤儿轮。
- [x] **D2 自动 attach 范围**：只自动 attach 当前可见会话；多窗口/多端以现有 `streamAttachHub` 订阅与回放语义为准，不自动抢接另一窗口正在查看的流。
- [x] **D3 实施顺序与方式**：按 **P0（T0/T1/T2/T5 + daemon 重建）→ P1（T3/T4/T7）→ P2（T6）** 全面实施；采用 Native 方式在当前会话逐任务执行，每个任务先写失败测试、独立验证/提交，最后做整分支回归与真机验收。

---

## 七、本次先提交的 issue

- `#2750`：`finalizeStreamFlow` 早于 `request/end`/`turn/end` 释放会话互斥锁，下一轮可并发进入打乱事件顺序（已提交）
- 关联既有：`#2745`（中止后 mutex 泄漏/30s timeout）、`#2748`（刷新/断线不自动 attach + 30s 宽限中止）、`#2749`（Vite FS watcher EBUSY）、`#2740/#2742/#2738/#2736`（中止分类/span/timer）、`#2739/#2746`（前端过期请求）、`#2743/#2744`（长会话历史污染/慢查询）
- 运行构建建议：重建/重启 daemon 以包含 `#2701`（切会话保留后台流）及上述修复后再做真机稳定性回归。
