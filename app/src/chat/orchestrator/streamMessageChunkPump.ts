/**
 * streamMessageChunkPump —— 流式 chunk 泵的**逐帧处理**（S4 切分第 2 片，2026-12-12）
 *
 * **来源**：`streamMessageAttempts.runStreamAttempts` 的 `while (!result.done)` 循环体分支
 * （正文擦洗 / chunk 级护栏 / 入缓冲与批量 flush / `yield`；thinking 防抖合并）与流尾收口
 * （残留擦洗 → 入缓冲 → flush → `yield` 残留）。**泵循环本身仍留在
 * `streamMessageAttempts`** —— 它是 turn 边界的两条结构循环之一
 * （`tests/chat/loopKernelLayering.test.ts` 棘轮）。
 *
 * **拆分手法**：跨帧可变状态收进 `ChunkPumpState`（**原地回写**，不逐帧传值），
 * 外部依赖收进 `ChunkPumpIo`；两个 flush 触发器（thinking 防抖 / 正文批量）随状态搬迁，
 * 供泵体与调用方 `catch`（流中断）分支共用**同一实现**。
 *
 * **行为等价**（逐字搬迁）：chunk 顺序、落盘时机（正文 64KB/2s、thinking 50 条/2s 先到先刷）、
 * 打码在 buffer / `yield` **之前**（所见即所存，§1.6）、流尾残留补齐顺序均未改动。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { runOutputGuards } from '@openliri/infra/security';
import type { OutputGuard } from '@openliri/kernel';
import type { StreamingThinkScrubber } from '@openliri/service/streaming';
// B5-2㊸/㊹ 合一：THINKING_BATCH_SIZE / THINKING_BATCH_MS 唯一真源在 ../streamingLlm.js
import { THINKING_BATCH_SIZE, THINKING_BATCH_MS } from '../streamingLlm.js';
// L3（2026-12-12）P2：帧归一（正文 / 思考 / 忽略）与工具轮共用同一判形实现
import { normalizeAttemptFrame } from '../attempt/attemptRunner.js';
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';
import type { makeEventEmitter } from './streamMessageEvents.js';
import {
  countStreamChunk,
  type StreamLoopStats,
} from './preSendContextProtection.js';
import type { ThinkingProviderChunk } from '@modules/ai';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';

// 复用与原编排函数**同名**的 logger ⇒ 日志 `module` 字段与拆分前逐字一致（`chat:streamFlow`）。
const logger = getLogger('chat:streamFlow');

/** 正文 chunk 聚合落盘阈值（STAGE-A/A-2① 的 A-3 触发策略：字节 / 时间先到先刷） */
const TEXT_BATCH_MAX_BYTES = 64 * 1024;
const TEXT_BATCH_MS = 2000;

/**
 * 泵的跨帧可变状态。
 *
 * **`accumulatedContent` 跨重试轮累加**（截断续写依赖它，不得在轮末清零）；
 * 其余字段属**每轮**状态，由 `resetChunkPumpRound` 在每轮请求开始时复位。
 */
export interface ChunkPumpState {
  /** 本轮累计正文（跨重试轮累加） */
  accumulatedContent: string;
  /** 本轮首个**内容 chunk** 时刻（TTFT；擦洗后为空不算）；无内容 ⇒ `null` */
  firstContentChunkAt: number | null;
  /** 正文批量落盘的未 flush 字节数 */
  textAccumBytes: number;
  lastTextFlushAt: number;
  /** thinking 防抖缓冲（KB-EVENT-BATCH） */
  thinkingAccum: string[];
  lastThinkingFlushAt: number;
  /** 流式统计（与调用方共享同一对象） */
  streamStats: StreamLoopStats;
}

/** 泵的外部依赖（每轮重建：`thinkScrubber` 与护栏快照都是每轮状态） */
export interface ChunkPumpIo {
  host: ChatOrchestratorHost;
  sessionId: string;
  assistantMessageId: string;
  /** 仅用于空闲心跳日志（与拆分前一致） */
  turnModel?: string;
  emitEvent: ReturnType<typeof makeEventEmitter>;
  thinkScrubber: StreamingThinkScrubber;
  /** G-8：chunk 级护栏快照（循环外 `list()` 一次；默认空注册 ⇒ 分支整体跳过） */
  chunkOutputGuards: readonly OutputGuard[];
}

/** 建立泵状态（`accumulatedContent` 从空起步，随轮累加） */
export function createChunkPumpState(
  streamStats: StreamLoopStats
): ChunkPumpState {
  return {
    accumulatedContent: '',
    firstContentChunkAt: null,
    textAccumBytes: 0,
    lastTextFlushAt: Date.now(),
    thinkingAccum: [],
    lastThinkingFlushAt: Date.now(),
    streamStats,
  };
}

/** 每轮请求开始复位**每轮**字段（`accumulatedContent` / `streamStats` 不动） */
export function resetChunkPumpRound(state: ChunkPumpState): void {
  state.firstContentChunkAt = null;
  state.textAccumBytes = 0;
  state.lastTextFlushAt = Date.now();
  state.thinkingAccum = [];
  state.lastThinkingFlushAt = Date.now();
}

/**
 * thinking 事件防抖合并落盘（KB-EVENT-BATCH）。
 *
 * thinking chunk 可达数十万条，逐条落盘使 events.jsonl 膨胀到 90MB+、会话加载 O(N²)
 * 卡死（"重启后打不开"）⇒ 累积后按条数/时间合并为一条事件，内容全保留。
 *
 * M1-INV①（2026-08-31）：失败**可观测**（`warn` 级，单一实现见 `streamMessageEvents.ts`）——
 * 防抖窗口内已 `yield` 的内容若此刻进程退出将丢失，warning 是"刷新后思考丢失"的排查锚点。
 */
export async function flushThinkingEvents(
  state: ChunkPumpState,
  io: ChunkPumpIo
): Promise<void> {
  if (state.thinkingAccum.length === 0) return;
  const joined = state.thinkingAccum.join('');
  state.thinkingAccum = [];
  state.lastThinkingFlushAt = Date.now();
  await io.emitEvent(
    {
      // P3-7a: seq 由 append 原子分配（seq: 0）
      type: 'assistant/thinking',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId: io.sessionId,
      data: { content: joined, messageId: io.assistantMessageId },
    },
    'warn'
  );
}

/**
 * 正文缓冲落盘（STAGE-A/A-2①）。
 *
 * 缓冲实体在**存储层**（`EventLogStorage.bufferTextChunk / flushTextBuffer`）：
 * 所有权闭环（A-2①：`read/getTailSeq/append` 前自动 flush ⇒ 流进行中读路径也可见已入缓冲正文）、
 * F-2 schema（按 `messageId` 聚合为 `assistant/text-batch`）、A-1 批失败回退逐 chunk
 * 均由存储层内部执行；本层只保留 **flush 触发策略**（A-3）与计数复位。
 */
export async function flushTextBuffer(
  state: ChunkPumpState,
  io: ChunkPumpIo
): Promise<void> {
  state.textAccumBytes = 0;
  state.lastTextFlushAt = Date.now();
  try {
    await io.host.flushStreamEventBuffer(io.sessionId);
  } catch (e) {
    // @ignore-catch — flush 失败由存储层逐条日志 + A-1 回退兜底（CS03），不阻断流式
    logger.warn('streamMessage:flushStreamEventBuffer 异常', {
      sessionId: io.sessionId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * 处理**一帧** chunk（正文或 thinking）并按序 `yield` 给前端。
 *
 * 泵循环（`while (!result.done)` + chunk 间空闲心跳）留在调用方；本原语只做逐帧副作用：
 * Token 计数 → 擦洗 → 护栏 → 累积 / 入缓冲 / 条件 flush → `yield`。
 */
export async function* consumeStreamFrame(input: {
  chunk: string | ThinkingProviderChunk;
  state: ChunkPumpState;
  io: ChunkPumpIo;
}): AsyncGenerator<ChatStreamChunk, void, unknown> {
  const { chunk, state, io } = input;
  // L3（2026-12-12）P2：帧归一收敛到 `normalizeAttemptFrame`（与工具轮同一判形）
  const frame = normalizeAttemptFrame(chunk);
  if (frame.kind === 'text') {
    countStreamChunk(state.streamStats, false);
    // Think 标签擦洗：擦除 <think>…</think>（含内容）、剥离 <response> 标签（保留内容）。
    // 擦洗后为空（整块是标签或思考内容）→ 跳过累积、落盘与 yield。
    // token 水位统计仍用原始 chunk（思考内容同样消耗输出 token）。
    let scrubbedContent = io.thinkScrubber.scrub({
      content: frame.text,
      isComplete: false,
    }).content;
    if (scrubbedContent && io.chunkOutputGuards.length > 0) {
      const gated = runOutputGuards(io.chunkOutputGuards, scrubbedContent);
      if (gated.blocked || gated.redactedBy.length > 0) {
        // 不落原文（与 P4 审计同口径：仅元数据）
        logger.warn('streamMessage:chunk_output_guard_applied', {
          sessionId: io.sessionId,
          blocked: gated.blocked,
          redactedBy: gated.redactedBy,
          chunkLen: scrubbedContent.length,
        });
        scrubbedContent = gated.text;
      }
    }
    if (scrubbedContent) {
      // TTFT 接线（2026-09-22）：首个**产出可见正文**的 chunk ⇒ 首个 token。
      // 擦洗后为空（整块是 think 标签/思考内容）**不算** —— 模型未产出可见内容，
      // 计入会低报 TTFT。
      if (state.firstContentChunkAt === null) {
        state.firstContentChunkAt = Date.now();
      }
      state.accumulatedContent += scrubbedContent;
      io.host.unifiedTracker.onStreamChunk(frame.text, io.sessionId);

      // STAGE-A/A-2①：text chunk 入存储层缓冲（不落盘）；
      // flush 触发策略 A-3（64KB/2s 先到先刷）；落盘/聚合/回退在存储层
      await io.host.bufferStreamTextChunk(
        io.sessionId,
        io.assistantMessageId,
        scrubbedContent
      );
      state.textAccumBytes += Buffer.byteLength(scrubbedContent, 'utf-8');
      if (
        state.textAccumBytes >= TEXT_BATCH_MAX_BYTES ||
        Date.now() - state.lastTextFlushAt >= TEXT_BATCH_MS
      ) {
        await flushTextBuffer(state, io);
      }

      yield {
        type: 'text',
        content: scrubbedContent,
        sessionId: io.sessionId,
        messageId: io.assistantMessageId,
      };
    }
  } else if (frame.kind === 'thinking') {
    const thinkingFrame = frame.chunk;
    countStreamChunk(state.streamStats, true);
    if (thinkingFrame.content) {
      // TTFT 接线（2026-09-22）：首个**有内容**的 thinking chunk 同样算首个 token
      // （推理模型的可见输出自思考开始）
      if (state.firstContentChunkAt === null) {
        state.firstContentChunkAt = Date.now();
      }
      io.host.unifiedTracker.onStreamChunk(
        typeof thinkingFrame.content === 'string'
          ? thinkingFrame.content
          : JSON.stringify(thinkingFrame.content),
        io.sessionId
      );
    }

    // M1 事件溯源：thinking chunk 防抖合并落盘（KB-EVENT-BATCH）
    const thinkingContent =
      typeof thinkingFrame.content === 'string'
        ? thinkingFrame.content
        : JSON.stringify(thinkingFrame.content);
    state.thinkingAccum.push(thinkingContent);
    if (
      state.thinkingAccum.length >= THINKING_BATCH_SIZE ||
      Date.now() - state.lastThinkingFlushAt >= THINKING_BATCH_MS
    ) {
      await flushThinkingEvents(state, io);
    }

    const thinkingChunk: ChatStreamChunk = {
      type: 'thinking',
      content: thinkingFrame.content,
      sessionId: io.sessionId,
      messageId: io.assistantMessageId,
    };
    yield thinkingChunk;
  }
}

/**
 * 流尾收口：flush 剩余 thinking → 擦洗器残留（未闭合标签片段）过同一护栏 →
 * 入正文缓冲 → flush 正文 → `yield` 残留。
 *
 * 顺序即契约：残留**先落盘再 `yield`**（Write-Ahead，§1.6），与流内 chunk 同批聚合（F-2）。
 */
export async function* finishChunkPump(input: {
  state: ChunkPumpState;
  io: ChunkPumpIo;
}): AsyncGenerator<ChatStreamChunk, void, unknown> {
  const { state, io } = input;
  // 流结束：flush 剩余 thinking 增量（KB-EVENT-BATCH）
  await flushThinkingEvents(state, io);
  // Think 标签擦洗收尾：flush 跨 chunk 缓冲的标签残留（如流末尾未闭合的
  // "<response" 片段），残留内容作为最后一段正文补齐，避免尾部内容丢失。
  let thinkResidual = io.thinkScrubber.flush();
  // G-8：流尾残留同属外发 chunk，过同一护栏（默认空注册 ⇒ 跳过）
  if (thinkResidual && io.chunkOutputGuards.length > 0) {
    const gated = runOutputGuards(io.chunkOutputGuards, thinkResidual);
    if (gated.blocked || gated.redactedBy.length > 0) {
      logger.warn('streamMessage:chunk_output_guard_applied', {
        sessionId: io.sessionId,
        blocked: gated.blocked,
        redactedBy: gated.redactedBy,
        chunkLen: thinkResidual.length,
        tailResidual: true,
      });
      thinkResidual = gated.text;
    }
  }
  if (thinkResidual) {
    state.accumulatedContent += thinkResidual;
    // STAGE-A/A-2①：残留正文入存储层缓冲，与流内 chunk 同批落盘（F-2）
    await io.host.bufferStreamTextChunk(
      io.sessionId,
      io.assistantMessageId,
      thinkResidual
    );
    state.textAccumBytes += Buffer.byteLength(thinkResidual, 'utf-8');
  }
  // STAGE-A/A-2①：流结束 flush 剩余 text 缓冲（含收尾残留）——正文完整
  // 落盘（Write-Ahead，§1.6）后再 yield 残留内容
  await flushTextBuffer(state, io);
  if (thinkResidual) {
    yield {
      type: 'text',
      content: thinkResidual,
      sessionId: io.sessionId,
      messageId: io.assistantMessageId,
    };
  }
}
