// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * chat-handlers.ts — 聊天相关 HTTP 处理器（从 LocalHTTPService 提取）
 */

import type http from 'http';
import { randomUUID } from 'crypto';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { tryParseJson } from './session-handlers-utils';
import { deriveYieldState } from './session-handlers';
import { resolvePendingWake } from './sessionWaitFields';
import { handleError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI';
import { CLIENT_DISCONNECT_GRACE_MS } from '@openliri/infra/constants';
import { buildStreamChunkFrame } from './chatStreamFrames';
import {
  ATTACH_HEARTBEAT_MS,
  ATTACH_SLOW_CLIENT_MAX_BUFFER,
  beginRun,
  hasAttachableRun,
  hasSubscribers,
  openAttach,
  getAttachRunStatus,
} from './streamAttachHub';
import {
  clearGraceDeadlineOnAttach,
  createGracefulDetach,
  getGraceRemainingMs,
} from './streamDisconnectGrace';
import { LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';
import {
  getLogger,
  recordSessionAttachRecovered,
} from '@openliri/infra/monitoring';
import {
  safeFlush,
  SSE_RESPONSE_HEADERS,
  abortSessionOnClose,
  respond404IfSessionUnavailable,
} from './chatHandlerSupport';
export type { ChatErrorBody } from './chatHandlerSupport';
export { mapChatErrorResponse } from './chatHandlerSupport';
export { handleChatCompletions } from './chatRequestHandlers';

const logger = getLogger('http:chat');

export async function handleSessionStreamingStatus(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    // SESS-12（2026-12-20）：存在性与归属校验（与 /chat/completions、/resume 同口径）
    if (await respond404IfSessionUnavailable(sessionId, res)) return;
    const coreAPI = getCoreAPI();
    const streaming =
      coreAPI.chatManager?.isSessionStreaming(sessionId) ?? false;
    // N-45：会话级 yield 状态（读时派生）——
    // `'waiting'` = 本轮已让出、仍在等子任务结算；`'unresolved'` = 已让出但未能自动恢复。
    // 前端据此在会话级提示条上给出准确状态（消息级承载已被 store 丢弃，见台账 N-48）。
    const yieldState = await deriveYieldState(sessionId);
    // 等待态可见性（2026-09-27）：自唤醒类长等待（sleep_for 等）—— 见 resolvePendingWake 注释。
    const pendingWake = await resolvePendingWake(sessionId);
    /**
     * 2026-12-02：会话**持久化状态**（`DataSessionStatus`）同源下发。
     *
     * 浮动栏的「等待审批」原由前端消息派生（`hasPendingApproval(messages)`），与侧栏
     * `requires_action` 徽标是两套判据；改由本字段作为唯一来源（消息加载时序不再影响徽标）。
     * 直读持久层而非内存态：与列表接口同口径（内存态对 `error` 曾无映射）。
     */
    const sessionStatus = (
      await coreAPI.chatManager?.getSessionGateway().getSession(sessionId)
    )?.status;
    /**
     * 2026-12-02（B4）：本会话是否有**可 attach 的 run**。
     *
     * `streaming`（`chatManager` 有 abortController）≠ "可接入"：审批后续跑由服务端
     * 内部 `resumeStream()` 启动，不经 HTTP 流的 `beginRun` ⇒ attach 必 404。
     * 前端只在该字段为 true 时才显示「接入」，避免给出注定失败的动作。
     */
    const attachable = hasAttachableRun(sessionId);
    /**
     * #2748 建议 2：断开后所处 attach 宽限期的剩余毫秒数（未处于宽限期 ⇒ 不下发）。
     * 前端据此在浮动栏显示「连接已断开，xx 秒后中止本轮」倒计时，而不是静默等 30s 被中止。
     */
    const graceRemainingMs = getGraceRemainingMs(sessionId);
    const attachStatus = getAttachRunStatus(sessionId);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        sessionId,
        streaming,
        attachable,
        ...(attachStatus
          ? {
              runId: attachStatus.runId,
              lastSeq: attachStatus.lastSeq,
              ended: attachStatus.ended,
              ...(attachStatus.terminalStatus
                ? {
                    terminalStatus: attachStatus.terminalStatus,
                    terminalReason: attachStatus.terminalStatus,
                  }
                : {}),
              ...(attachStatus.terminationReason
                ? {
                    terminationReason: attachStatus.terminationReason,
                    runEndReason: attachStatus.terminationReason,
                  }
                : {}),
            }
          : {}),
        ...(graceRemainingMs !== undefined ? { graceRemainingMs } : {}),
        ...(yieldState ? { yieldState } : {}),
        ...(pendingWake ? { pendingWake } : {}),
        ...(sessionStatus ? { sessionStatus } : {}),
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'session_streaming_status',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'Internal server error',
    });
  }
}

/**
 * POST /v1/sessions/:id/stop — 停止该会话正在进行的回复（2026-12-02，B4）
 *
 * 与前端「停止」的区别：本地停止只 abort 当前页面的 SSE 读端；本端点直接中止
 * **后端**该会话的流 —— 包括审批后由服务端内部 `resumeStream()` 启动的续跑
 * （这类运行对本页只是 `remoteStreaming`，没有本地 controller 可 abort，
 * 此前用户无法从界面结束）。
 *
 * 幂等：没有在跑的流 ⇒ 200 `{ stopped: false }`（不报 404，前端可安全重试）。
 */
export async function handleStopSessionStream(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    // SESS-12（2026-12-20）：存在性与归属校验（与 /chat/completions、/resume 同口径）
    if (await respond404IfSessionUnavailable(sessionId, res)) return;
    const chatManager = getCoreAPI().chatManager;
    const streaming = chatManager?.isSessionStreaming(sessionId) ?? false;
    // 2026-12-05（事故 session_mxa7h10r0a91d1ba17）：**无条件**调用。
    // 上一版仅在 `streaming=true` 时调用，导致「流已结束、但编排计划仍在跑」时
    // 停止接口返回 stopped=false 且 `abortSessionPlans` 不执行 ⇒ 失控计划继续消耗预算。
    // `abortSessionStream` 内部先 `abortSessionPlans`（无活跃计划时是 no-op），对显式停止是正确语义；
    // 注意与 SSE `res.on('close')` 的 `abortSessionOnClose` 区分：那里必须保留 streaming 判据，
    // 否则会把正常完成的 PDL 误中止。
    chatManager?.abortSessionStream(sessionId, 'user');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ sessionId, stopped: streaming }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'session_stop_stream',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'Internal server error',
    });
  }
}

/**
 * GET /v1/sessions/:id/attach?from_seq=N[&run_id=…] — 只读接入正在输出的这一轮
 *
 * Spec：`.trae/specs/stream-attach.md` §4（契约）/ §5.3（实现点）。
 *
 * 与主链路的唯一区别：attach **只写自己的 res**，绝不调用 `abortSessionStream` ——
 * 订阅端断开只是少了一个观察者，不得中止本轮（验收项 4）。
 */
export async function handleAttachStream(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  // SESS-12（2026-12-20）：存在性与归属校验（防跨身份 attach 他人流 / 不存在 id 返回 200）
  if (await respond404IfSessionUnavailable(sessionId, res)) return;
  const query = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
  const rawFromSeq = query.searchParams.get('from_seq');
  const fromSeq =
    rawFromSeq === null || rawFromSeq.trim() === '' ? 0 : Number(rawFromSeq);
  if (!Number.isInteger(fromSeq) || fromSeq < 0) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          type: 'invalid_request_error',
          code: 'invalid_from_seq',
          message: 'from_seq 必须是非负整数',
        },
      })
    );
    return;
  }

  const opened = openAttach(
    sessionId,
    fromSeq,
    query.searchParams.get('run_id') ?? undefined
  );
  if (!opened.ok) {
    res.writeHead(opened.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(opened.body));
    return;
  }

  res.writeHead(200, SSE_RESPONSE_HEADERS);
  if (res.socket) res.socket.setNoDelay(true);

  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  // P2-5（2026-12-20）：记录关闭事实 —— 回放阶段客户端断开时不再登记死订阅/心跳
  let closed = false;
  const writeRaw = (chunk: string): void => {
    if (res.destroyed || res.writableEnded) return;
    res.write(chunk);
    safeFlush(res);
  };
  const finish = (): void => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
    if (!res.writableEnded) res.end();
  };
  res.on('close', () => {
    closed = true;
    unsubscribe?.();
    unsubscribe = undefined;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
  });

  const { snapshot } = opened;
  writeRaw(snapshot.metaFrame);
  snapshot.replay.forEach((frame, i) => {
    writeRaw(`id: ${snapshot.fromSeq + i}\n${frame}`);
  });

  // 本轮已结束（保留期内）：回放已含尾部帧，回放完即关闭；无 `[DONE]` 表示本轮非正常收尾，
  // 客户端沿用既有判定（缺 `[DONE]` ⇒ 异常结束），这里不伪造终止帧。
  if (snapshot.ended) {
    finish();
    return;
  }
  // P2-5：回放期间已断开 ⇒ 不登记订阅，避免占用 ATTACH_MAX_SUBSCRIBERS 配额
  if (closed || res.destroyed || res.writableEnded) return;

  unsubscribe = opened.addSink({
    write(seq, frame) {
      if (res.destroyed || res.writableEnded) return false;
      // 慢订阅端（积压超限）⇒ 断开该订阅，由客户端凭最后 id 重连；绝不拖慢主链路
      if (res.writableLength > ATTACH_SLOW_CLIENT_MAX_BUFFER) return false;
      res.write(`id: ${seq}\n${frame}`);
      safeFlush(res);
      return true;
    },
    close() {
      finish();
    },
  });
  // addSink 同步返回；极端竞态下若期间已关闭则立即退订
  if (closed || res.destroyed || res.writableEnded) {
    unsubscribe();
    unsubscribe = undefined;
    return;
  }
  // #2748：已有人接管 ⇒ 清除宽限倒计时登记（与订阅状态同源，避免 UI 继续显示中止倒计时）
  clearGraceDeadlineOnAttach(sessionId);
  recordSessionAttachRecovered();

  heartbeat = setInterval(
    () => writeRaw(': heartbeat\n\n'),
    ATTACH_HEARTBEAT_MS
  );
  (heartbeat as unknown as { unref?: () => void }).unref?.();
  logger.debug('attach 已接入', {
    sessionId,
    runId: snapshot.runId,
    fromSeq,
    nextSeq: snapshot.nextSeq,
    replayCount: snapshot.replay.length,
  });
}

/**
 * GET /v1/sessions/:id/checkpoints/latest — P2-1 获取最新检查点
 * 断线重连时前端用此端点恢复任务状态
 */
export async function handleLatestCheckpoint(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    const checkpoint =
      await coreAPI.chatManager?.getLatestCheckpoint(sessionId);
    // A1 修复（预算挂起可见性）：挂起检查点在**轮首撞限、尚未完成任何工具**时是**空消息快照**
    // （真实载荷在 `metadata.budgetSuspend` / `pendingToolCalls`）。原判据仅看「messages 非空」
    // ⇒ 会把一个真实挂起误报为 `checkpointAvailable:false`（真实 E2E 实证，spec §6.5 查询面缺口）。
    // 判据在**端点侧**区分：带 `budgetSuspend` 标记者即使消息为空也如实可见；
    // `StreamingAutoCheckpoint.restore()` 的「可续跑」过滤键（`STREAMING_CHECKPOINT_META_KEY`）**不变**（二者判据不同）。
    const meta = checkpoint?.metadata as unknown as
      | Record<string, unknown>
      | undefined;
    const isBudgetSuspend = meta?.['budgetSuspend'] != null;
    const hasMessages = !!(
      checkpoint &&
      checkpoint.messages &&
      checkpoint.messages.length > 0
    );
    if (checkpoint && (hasMessages || isBudgetSuspend)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          sessionId,
          checkpointAvailable: true,
          checkpointId: checkpoint.id,
          // A1：如实暴露 label（挂起检查点 = 'budget_suspend'）
          label: checkpoint.label,
          messages: checkpoint.messages,
          // P1 修复：回传 metadata（含 abortRecovery 标记），此前缺失导致前端
          // checkAbortRecoveryImpl 读 data.metadata 恒为 undefined，恢复提示永不弹出
          metadata: checkpoint.metadata,
        })
      );
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({ sessionId, checkpointAvailable: false, messages: [] })
      );
    }
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'latest_checkpoint',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'Internal server error',
    });
  }
}

/**
 * 序列化 resumeStream 的 chunk 为 SSE JSON 载荷（与主链路共用 `buildStreamChunkFrame`）。
 * P2（2026-12-20）：此前本函数自带一份 switch，漏掉 question/todo/execution_phase/
 * doc_workflow/deliverable 等帧 ⇒ resume 路径丢帧；现委托唯一帧构造点，线格式与主链路一致。
 * @returns JSON 字符串；无法序列化的 chunk 返回 null（调用方跳过）
 */
function serializeResumeChunk(chunk: string | ChatStreamChunk): string | null {
  const normalized: ChatStreamChunk =
    typeof chunk === 'string'
      ? { type: 'text', content: chunk, sessionId: '' }
      : chunk.type === 'error' && !chunk.content
        ? { ...chunk, content: 'Unknown error' }
        : chunk;
  const frame = buildStreamChunkFrame(normalized, {
    id: 'resume',
    created: Math.floor(Date.now() / 1000),
    model: '',
  });
  if (!frame) return null;
  return frame.slice('data: '.length).replace(/\n\n$/, '');
}

/**
 * POST /v1/sessions/:id/resume — P2-1 从检查点恢复 SSE 流
 * 前端重连时调用，重建 SSE 流从断点继续执行工具循环
 */
export async function handleResumeChat(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const body = await ctx.readRequestBody(req);
  let request: { session_id?: string; checkpoint_id?: string };
  try {
    request = JSON.parse(body);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
    return;
  }

  const sessionId = request.session_id;
  const checkpointId = request.checkpoint_id;
  if (!sessionId || !checkpointId) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { message: 'session_id and checkpoint_id are required' },
      })
    );
    return;
  }

  // 多租户 P3：恢复流同样先判会话可用性（SSE 头一旦写出就无法再改 404）
  if (await respond404IfSessionUnavailable(sessionId, res)) return;

  // SSE 头（与 handleStreamingChat 一致）
  res.writeHead(200, SSE_RESPONSE_HEADERS);

  // 2026-11-18（Spec `.trae/specs/stream-attach.md` §12 限制 1 的收口）：
  // 续跑流同样接入只读 attach —— 否则「断线 → 续跑」产生的这一轮对 attach 恒 404。
  // runId 用独立前缀，避免与 `/v1/chat/completions` 的 `chatcmpl-*` 混淆。
  const attachRun = beginRun(sessionId, `resume-${randomUUID().slice(0, 8)}`);

  // 2026-11-18（Spec `.trae/specs/stream-attach-grace.md` §11.2 的 P2）：续跑流同样支持
  // "断开后在宽限期内后台继续"——与主链路共用同一个控制器（判定口径不得分叉）。
  const detachCtl = createGracefulDetach({
    graceMs: CLIENT_DISCONNECT_GRACE_MS,
    sessionId,
    onAbort: () => abortSessionOnClose(sessionId),
    hasSubscribers,
  });

  const writeFrame = (frame: string): void => {
    attachRun.publish(frame);
    if (detachCtl.isDetached() || res.destroyed || res.writableEnded) return;
    res.write(frame);
    safeFlush(res);
  };

  // K4b（2026-09-06）：仅流式中才中止（正常收尾的 close 不误伤后台 PDL）
  // 2026-11-18：宽限期 > 0 时改为"进入后台"，中止由宽限定时器兜底
  res.on('close', () => {
    if (detachCtl.tryDetach('close')) return;
    abortSessionOnClose(sessionId);
  });

  let streamHadError = false;
  let resumeTerminalStatus: 'done' | 'aborted' | 'error' = 'done';
  let resumeTerminationReason: string | undefined;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  try {
    const coreAPI = getCoreAPI();
    const generator = coreAPI.chatManager!.resumeStream(
      sessionId,
      checkpointId
    );

    // P2：resume 长工具等待期间发送保活心跳（与主链路每 15s 一致），
    // 避免前端把长 TTFB/工具执行误判为空闲超时。
    keepalive = setInterval(() => {
      if (detachCtl.isDetached() || res.destroyed || res.writableEnded) return;
      try {
        res.write(': heartbeat\n\n');
        safeFlush(res);
      } catch {
        // @ignore-catch — 心跳写失败停止保活，不阻断主流程
        if (keepalive) clearInterval(keepalive);
        keepalive = undefined;
      }
    }, 15_000);
    keepalive.unref?.();

    let result = await generator.next();
    while (!result.done) {
      if (res.destroyed || res.writableEnded) {
        // 宽限期内转入后台继续泵；grace=0 时保持既有"断开即停"
        if (!detachCtl.tryDetach('loop')) {
          resumeTerminalStatus = 'aborted';
          resumeTerminationReason = 'client_disconnected';
          break;
        }
      }

      const value = result.value as string | ChatStreamChunk;
      if (typeof value !== 'string' && value.type === 'error') {
        streamHadError = true;
        resumeTerminalStatus = 'error';
        resumeTerminationReason = value.errorCode ?? 'stream_error';
      }
      // P1 修复：统一 OpenAI 兼容包装（此前对象 chunk 平铺发送，前端解析丢失内容）
      const data = serializeResumeChunk(value);
      if (data !== null) {
        writeFrame(`data: ${data}\n\n`);
      }
      result = await generator.next();
    }

    // P2：异常收尾（已发出 error 帧）不得无条件补 [DONE] 伪装正常完成
    if (
      !streamHadError &&
      (detachCtl.isDetached() || (!res.destroyed && !res.writableEnded))
    ) {
      writeFrame('data: [DONE]\n\n');
    }
  } catch (err) {
    resumeTerminalStatus = 'error';
    resumeTerminationReason =
      err instanceof Error ? err.message : 'resume_failed';
    await handleError(err, { module: 'infra:http', action: 'resume_chat' });
    if (detachCtl.isDetached() || (!res.destroyed && !res.writableEnded)) {
      writeFrame(
        `data: ${JSON.stringify({ __pyapp_type: 'error', content: '恢复失败' })}\n\n`
      );
    }
  } finally {
    // 三条出口（正常 / 异常 / 客户端断开）统一收口本轮
    if (keepalive) {
      clearInterval(keepalive);
      keepalive = undefined;
    }
    detachCtl.finish();
    attachRun.end({
      status: streamHadError ? 'error' : resumeTerminalStatus,
      ...(resumeTerminationReason
        ? { terminationReason: resumeTerminationReason }
        : {}),
    });
    if (!detachCtl.isDetached() && !res.destroyed && !res.writableEnded) {
      res.end();
    }
  }
}

/**
 * POST /v1/chat/question-answer — 用户回答 AI 提问
 */
export async function handleQuestionAnswer(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = tryParseJson(body);
    if (!data) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'Invalid JSON body',
      });
      return;
    }
    const { questionId, answers, sessionId } = data;

    // 残余项 3（2026-08-26）：校验加强——questionId 必须为非空字符串，
    // answers 必须为非空字符串数组（原仅 Array.isArray，字符串/对象可绕过）
    const validAnswers =
      Array.isArray(answers) &&
      answers.length > 0 &&
      answers.every((a) => typeof a === 'string' && a.trim().length > 0);
    if (typeof questionId !== 'string' || !questionId.trim() || !validAnswers) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'questionId 和 answers（非空字符串数组）为必填项',
      });
      return;
    }

    const coreAPI = getCoreAPI();

    // P0-1: 传 sessionId 精确定位，多会话并行不串扰
    // 问题二-1（2026-08-26）：await 落盘强一致——落盘失败上抛 → 500，
    // 前端显示"保存失败"可重试，杜绝"显示成功但刷新后回答消失"
    const resolved = await coreAPI.resolveInteraction(
      questionId,
      answers as string[],
      sessionId as string | undefined
    );
    if (resolved) {
      // K6 修复（2026-09-06）：不再返回 content 占位确认文案。
      // 此前返回 "已收到您的回答，正在继续处理…" 会被前端 QuestionBlock → ChatMessage
      // 的 onQuestionResponse 链 addMessage 成常驻 assistant 消息（该链为"非流式最终
      // 内容"设计）；流式场景 reactToolLoop 会继续产出真实回复，占位句被误当最终回复
      // → UI 一直显示该条且每次提问叠加一条（K6，UI 走查发现）。
      // 前端已由 QuestionBlock 内部置 submitted 态（BUG-11 清 hasPendingQuestion），
      // 无需额外确认文案。
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // 未命中（第五十二次清理：非流式 continueInteraction 已删除，统一走流式 promise 恢复）
    // 2026-12-12（P2 剩余批次）：原载荷带 `resolved:false` —— 与 404 语义重复，前端只判状态码
    sendApiError(res, {
      status: 404,
      code: 'interaction_not_found',
      message: '未找到匹配的待处理交互',
    });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * GET /v1/settings/data-directory — 获取数据目录信息
 */
export async function handleGetDataDirectory(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const {
      resolvePyappHome,
      resolveBuiltinPyappHome,
      getUserDataDirOverride,
      arePathsEqual,
    } = await import('@openliri/infra/environment');

    const currentDir = resolvePyappHome();
    const configuredDir = getUserDataDirOverride();
    // P3（2026-12-05）：用纯函数计算"启动默认目录"，不再临时清空/恢复 override
    // （全局可变状态的同步窗口虽无 await，但属不必要的共享状态读写）。
    const defaultDir = resolveBuiltinPyappHome();
    // `main.ts`/`pyapp.ts` 在用户**未设置**时也会写 LIRI_HOME ⇒ 与内置默认一致时
    // 不算"外部覆盖"，否则设置页会恒显黄色提示（误导）。
    const builtinDir = resolveBuiltinPyappHome({} as NodeJS.ProcessEnv);

    // 读取环境变量，判断是否有外部覆盖
    const envLiriHomeRaw = process.env['LIRI_HOME']?.trim() || null;
    const envLiriHome =
      envLiriHomeRaw && !arePathsEqual(envLiriHomeRaw, builtinDir)
        ? envLiriHomeRaw
        : null;
    const envLiriDataDir = process.env['LIRI_DATA_DIR']?.trim() || null;

    // P3（2026-12-05）：`?stats=1` ⇒ 预估迁移体积/文件数（设置页勾选"迁移现有数据"时按需请求，
    // 避免每次打开设置页都遍历大目录）。
    let dataStats:
      | import('@openliri/infra/environment/directoryStats').DirectoryStats
      | null = null;
    // 2026-12-06：直接解析 query string，避免用 URL 拼接 dummy base 引入 host 字面量
    // （`lint:endpoints` 对 localhost/127.0.0.1 有棘轮；这里只关心 `?stats=1`）。
    const statsParam = new URLSearchParams(
      (req.url ?? '').split('?')[1] ?? ''
    ).get('stats');
    if (statsParam === '1') {
      // 启动面隔离：体积统计只在按需请求时加载（不进 environment/index 的 eager 图）
      const { summarizeDirectory } =
        await import('@openliri/infra/environment/directoryStats');
      dataStats = await summarizeDirectory(currentDir);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        currentDirectory: currentDir,
        configuredDirectory: configuredDir || null,
        defaultDirectory: defaultDir,
        envLiriHome,
        envLiriDataDir,
        dataStats,
      })
    );
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:chat',
      action: 'get_data_directory',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: String(error),
    });
  }
}
