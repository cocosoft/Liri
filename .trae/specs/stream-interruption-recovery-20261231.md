# 流式中断误报与 attach 恢复整改方案（2026-12-31）

- 状态：📝 待评审/待实施（本次仅记录问题与修复方案）
- 来源会话：`session_myay243za3d8441186`
- 关联 issue：
  - [#2782 客户端：切换/重连误报“流式响应中断”，attach 丢弃 id/runId 且断线不续传](https://github.com/cocosoft/Liri/issues/2782)
  - [#2783 服务端：attach 协议缺少终态语义与游标元数据](https://github.com/cocosoft/Liri/issues/2783)
- 历史关联：#2748、#2684、#2770

## 1. 问题事实（证据）

- 会话服务端日志无该会话的模型流失败（无 `provider 流式失败` / `ECONNRESET` / `fetch failed`）。
- 最近一轮 `2026-12-31T08:17:43–08:37:37Z` 运行约 20 分钟（`durationMs=1195745`、33,565 chunk），以 `finishReason=stop` 正常结束。
- 期间服务端记录到的异常连接生命周期：
  - `02:30:56` `req.on(close) 触发 — 中止会话流` → turn 1 `system_aborted`；
  - `04:53:53`、`04:57:39`、`06:38:45` `SSE 客户端断开，进入后台继续（宽限期内等待接入）{graceMs:30000}`。
- 界面文案 `流式响应中断` 来自客户端 `chat.streamInterrupted` / `STREAM_INTERRUPTED`：
  - `client/src/services/chatService.ts:1519-1524`：attach SSE 未能以 `[DONE]` 收尾即产出该错误；
  - `chatService.ts:1539-1544`：attach 请求异常同样以 `STREAM_INTERRUPTED` 上报；
  - `attachStreamImpl`（`client/src/stores/chat/chat-message-actions.ts:773-914`）仅在 `ATTACH_CURSOR_GAP` 时重试一次，不重连；
  - `attachStream` 忽略 `id:` 行与 `attach_meta` 元数据，无法得到 `runId/lastSeq` 续传。
- 服务端 `handleAttachStream`（`app/src/infrastructure/http/handlers/chat-handlers.ts`）与 `streamAttachHub`：
  - `attach_meta` 只有 `runId/fromSeq/nextSeq`，无终态/`lastSeq`；
  - `snapshot.ended` 时回放完直接关闭，异常结束没有显式终态帧；
  - `/v1/sessions/:id/streaming` 不返回 `runId/lastSeq/终态原因`。
- 备注：`sessions/8f42488a/session_myay243za3d8441186/events.jsonl` 停在 03:26Z 是历史分区迁移后事件已转入 `session-kernel/s_session_myay243za3d8441186/events.v2.jsonl`（持续更新），不是事件落盘停止；排查时需看 kernel 事件日志。

## 2. 根因

“流式响应中断”是客户端对**传输层异常/EOF 无终态**的笼统兜底文案，与后端真实执行失败共用出口：

1. 切会话/刷新导致 SSE detach，后端进入 30s 宽限并可能后台继续；前端 attach 接管失败或流 EOF 时直接表现为“流式响应中断”；
2. attach 不解析 `id:`/`runId`、无自动重连，断线后不能从 `lastSeq` 续传；
3. attach 协议没有结构化终态（正常完成 `[DONE]`、中止/异常 `attach_end`、终止原因），客户端只能凭缺 `[DONE]` 猜测；
4. 错误处理将“页面连接状态”与“本轮任务状态”混在同一个 `STREAM_INTERRUPTED` / 全局 `error` 中，UI 无法区分后台继续、重连中、已中止、真失败。

## 3. 修复方案

### P0-1 服务端 attach 协议补终态与游标（#2783）

- `streamAttachHub` 为每个 run 记录终态 `done|aborted|error`、`terminationReason`、`lastSeq`；
- `handleAttachStream`：
  - 正常结束保留 `[DONE]` 语义；
  - 异常/中止在关闭前发布显式 `attach_end` 帧（`runId`、`status`、`terminationReason`、`lastSeq`），保留期回放同样带终态帧；
  - 绝不把异常/中止伪造为正常 `[DONE]`；
- `attach_meta` 增加 `lastSeq`（以及可选终态）；`GET /v1/sessions/:id/streaming` 增加 `runId`、`lastSeq`、`ended`、`terminalReason`；
- 补线格式/契约单测：正常流 `[DONE]`、异常流 `attach_end`、回放与实时一致、`run_mismatch`/`cursor_gap` 字段完整。

### P0-2 客户端 attach 自动续传与状态分层（#2782）

- `chatService.attachStream` 解析 `id: <seq>` 和 `attach_meta`，维护 `lastSeq/runId` 并持久到 attach 结果元数据；
- `attachStreamImpl` 增加有界重连（退避、可被 abort 中断）：
  - 传输异常/EOF 无终态/超时 → 先查 `/streaming` 或等待终态帧；
  - 后端仍 `streaming && attachable`：不写全局 `error`，以 `fromSeq=lastSeq&runId=...` 自动续传，UI 显示“连接中断，正在续传/后台仍在运行”；
  - 后端已无活跃 run：`getMessages` 对账并按终态展示（完成/中止/失败）；
  - 只有确认本轮错误/被中止，或重连耗尽且后端不可接续，才显示终止错误；
- 拆分错误码/文案：
  - 传输层可恢复：`ATTACH_TRANSPORT_INTERRUPTED`（提示续传中，非失败）；
  - 本轮被中止：`STREAM_RUN_ABORTED`（带原因/宽限到期）；
  - 本轮执行失败：`STREAM_RUN_FAILED`；
  - 游标问题：`ATTACH_CURSOR_GAP` 按 `nextSeq` 续传；
  - `STREAM_INTERRUPTED` 不再作为切换/重连的默认错误；
- 保持#2770 的增量 chunk 应用；结束清理只在确认终态后进行，失败对账不覆盖实时正文；
- 补测试：切走/切回、attach EOF 无 `[DONE]`、网络异常、`cursor_gap`、后台完成/中止/失败；断言无重复消息、不误报。

### P1 观测与运维

- 前后端记录 attach 生命周期日志：`runId`、`fromSeq/lastSeq`、重连次数、最终 `terminalReason`、是否 transport error；
- 增补指标：attach 重连次数、transport 中断与真实失败比例、宽限到期中止数；
- 文档补充：`docs/workbench-mcp` 不相关；更新 `.trae/specs/stream-attach*.md` 契约说明。

## 4. 验收标准

1. 切会话（含离开超过 30s 宽限前返回）或刷新后，若后端仍运行，客户端自动 attach/续传，**不显示“流式响应中断”**，正文/工具实时更新；
2. attach 传输短暂断开自动从 `lastSeq` 续传，最终正文不重复、不缺失；
3. 后端真正失败或宽限到期中止时，显示具体终态（失败/已中止/原因），不再笼统“流式响应中断”；
4. `handleAttachStream` 线格式单测覆盖 `[DONE]`、`attach_end`、保留期回放与 409 元数据；
5. 客户端 attach 单测覆盖自动续传与各终态分支，`bun test` 与相关 typecheck/lint 通过。
