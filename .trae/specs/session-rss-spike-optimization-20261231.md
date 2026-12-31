# 会话系统 RSS 飙升专项优化（2026-12-31）

> **状态**：已落地并完成运行态回归验证。
> **触发**：`session-stability-hardening-20261231-acceptance.md` §4.5 记录的 6 workers 并发重历史会话场景 RSS 峰值 ~2.5GB、`/v1/sessions` 偶发 10s 延迟。

## 1. 根因（实测证据）

在用户 daemon 上对 6 个重会话（3 个 kernel + 3 个 legacy）并发压测，定位到三类重复放大：

1. **identity 读取解析完整 projection surface 快照**
   - `GET /v1/sessions/:id/stats`、`/projections`、turn-outline、event-search、input-queue 等只需要 `generation/lastSeq/eventCount/eventRevision`，却调用 `CoreAPI.getSessionObservation()`；
   - kernel 路径 `KernelSessionRuntime.observe()` 读取并校验 `.projection.v1.json`（单会话最大 ~7MB，含完整 surface/messages），每次执行 `JSON.parse` + `snapshotChecksum` 的整对象 `JSON.stringify`；
   - 实测 6 会话 × 8 轮 `/stats`：RSS 峰值 **3085.3MB**、耗时 **20.6s**。
2. **`/observation` 返回完整 surface**
   - 每次返回 ~7.3MB（含 summary/surface），且同样加载完整 projection 快照；
   - 6 会话 × 4 轮并发 `/observation`：RSS 峰值 **2895.8MB**、耗时 **11.0s**。
3. **legacy 事件快照 / 消息派生内存高水位**
   - `EventLogStorage` 默认快照预算 10,000 事件 / 200MB/会话，`fromSeq=1` 的派生读取会建整段热窗口快照；
   - legacy `/stats` 的 identity 读取直接拉取全量事件；`/messages` 派生（`excludeTypes` 排除 thinking）也会触发快照构建；
   - kernel `eventsCache` / 投影缓存 /消息派生缓存均只按 32 条计数，无字节上限，重会话并发冷读会叠加高水位。

## 2. 修复内容

- **轻量 observation meta**：
  - 新增 `SessionObservationMeta` 与 `KernelSessionRuntime.observeMeta()`；
  - projection 快照落盘同时写小元数据 `.projection.meta.v1.json`，旧快照无元数据时仅读文件头 4KB 解析 identity（不解析完整 surface）；
  - `CoreAPI.getSessionObservationMeta()` 接入 stats、projections、turn-outline、event-search/prewarm、global-search、input-queue、organization read-state、turn-revert；
  - legacy 路径新增 `SessionMessagesRead.getLegacyObservationMeta()` + `EventLogStorage.getEventCount()`（流式计数、按 tailSeq 缓存，不建快照、不保留事件数组）。
- **`/observation?meta=1` 轻量模式**：
  - 新增 `CoreAPI.getSessionObservationLite()`（identity + `liveTurnSnapshot`，不含 summary/surface）；
  - 客户端 `trajectoryService.getSessionObservation` 与 `sessionService.getObservation` 改为 `?meta=1`；
  - 默认 `/observation` 保留完整响应契约以兼容既有外部消费者。
- **内存预算加固**：
  - `EventLogStorage` 默认热窗口 10,000→**1,000** 事件、200MB→**16MB**；`excludeTypes` 派生读取不再构建快照；
  - `KernelSessionRuntime` 事件缓存 / 投影缓存新增 48MB 字节预算 + LRU 逐出（计数上限保持 32）；
  - kernel 消息派生缓存 32→8、`SessionMessagesRead` 派生消息缓存 32→8、持久化投影缓存内存条目 128→32。

## 3. 验证与前后对比

压测对象：6 个重会话（`session_mxwgk...`、`session_myay...`、`session_my00p...`、`session_my6pk...`、`session_my28...`、`session_my4y...`）。

| 场景 | 优化前 | 优化后 |
|---|---|---|
| 6×8 `/stats` 并发 | 峰值 3085.3MB / 20.6s | 峰值 1067.1MB（基线 1027.5MB，+40MB）/ 0.14s |
| 6×4 `/observation` 并发 | 峰值 2895.8MB / 11.0s | `?meta=1`：峰值 1028.7MB（基线 1018.7MB，+10MB）/ 52ms |
| 6×8 混合（sessions+messages×2+events recent） | 峰值 ~1555MB，`/v1/sessions` 曾 10s | 峰值 1280.0MB（基线 1066.6MB）/ 2.75s；并发中 `/v1/sessions` 轮询最大 461ms |
| EventLog 快照热窗口 | 10,000 事件 / 200MB/会话 | 1,000 事件 / 16MB/会话；`excludeTypes` 不建快照 |

> 说明：daemon 空闲基线约 1.0GB（应用本体 + 启动期已加载会话），仍可能因并发/启动期瞬时超过 1GB 健康阈值而出现 memory warning；本次专项解决的是并发重历史操作的 1.5–2GB 额外放大（2.5–3GB 峰值 → ~1.1–1.3GB）。

## 4. 自动化测试

- 新增：`app/tests/session/kernelObservationMeta.test.ts`、`kernelObservationLite.test.ts`、`legacyObservationMeta.test.ts`、`eventLogEventCount.test.ts`、`eventLogSnapshotBudget.test.ts`、`kernelMemoryBounds.test.ts`。
- 会话测试：`bun test tests/session` → **1056 pass / 0 fail**（224 files）。
- 既有验收子集：16 files → **295 pass / 0 fail**。
- client 目标测试：`trajectoryService.liveSnapshot`、`sessionFollowService`、`sessionOrganizationAttachments` → **28 pass / 0 fail**。
- typecheck：app / service / client 通过；`lint-architecture` 通过。

## 5. 后续可选

- 启动期仍会加载全部会话消息到内存（`loadSessionsFromGateway`），可另行评估懒加载以降低空闲基线。
- 默认 `/observation`（无 `meta=1`）仍返回完整 surface；新客户端已统一走轻量模式，旧调用方需自行迁移。
