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

import type {
  ReActEvent,
  ToolCallEntry,
  ToolResultEntry,
} from '@modules/query';
import { EXTERNAL_FETCH_TOOLS } from '@modules/query';
import type {
  ToolCall,
  ToolFailureKind,
  ToolResult,
} from '@modules/session/types/tool.js';
import type { Message } from '@modules/session/types/message.js';
import type { ToolLoopContext } from './ToolLoopRunner.js';
import { extractTodoData } from './services/ChatHelper';
import { resolvePersistedFailureKind } from './services/toolFailureText';
// S2-b-1（3b 修复）：pendingApproval 载荷判定（对象 / JSON 字符串统一口径）
import { isPendingApprovalPayload } from './services/approvalSuspension';
import { enterPhase, exitPhase } from '@openliri/infra/diagnostics';
import type { TodoBlockData } from '@openliri/service/runtime/api/todo-types';
import { getLogger } from '@openliri/infra/monitoring';
// 2026-12-07：只读 shell 判定复用 Bash 安全层（与 ReActLoop 的探索分类同源）
import { checkCompoundReadOnly } from '@openliri/infra/security/compoundReadOnly';
// S5（2026-12-12）：并发批次的上限与池化执行（分组判据的判定点在 toolActRound 侧）
import {
  MAX_PARALLEL_TOOL_CALLS,
  runToolCallsWithLimit,
} from './toolParallelExecution.js';
// 2026-12-12：执行期心跳复用共享状态块契约（`TOOL_RUNNING` 为"内部过渡"值）
import { STATUS_TYPE } from '@shared/types/status-types';
// 2026-12-12：心跳间隔属 B 类节奏常数 ⇒ 单一事实源在 infra constants（`lint:consts` D-2）
import { TOOL_RUN_HEARTBEAT_MS } from '@openliri/infra/constants';

const logger = getLogger('chat:reactToolLoop');

/**
 * 安全序列化（遗漏 3，2026-08-14 复查）：
 * ToolResult.result 类型为 unknown，工具可返回任意结构；循环引用/BigInt 会抛
 * TypeError → ReActLoop.run() 外层 catch 中断整轮剩余工具执行。失败降级为空串。
 */
export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch (err) {
    // 序列化失败（循环引用/BigInt 等异常结构）：降级空串，记录来源便于排查
    logger.warn('reactToolLoop:safeStringify failed', {
      error: String(err),
      valueType: typeof value,
    });
    return '';
  }
}

/** 工具执行进度条目（带 callId：同一轮多工具共用一个队列，进度必须能归位到具体调用） */
export interface ToolProgressEvent {
  callId: string;
  percentage: number;
}

/**
 * 工具执行进度队列（2026-12-02）。
 *
 * **为什么是队列而不是数组**：进度原本在执行期间收集到 `number[]`，等工具
 * `await` 结束才批量 `yield` ⇒ ① 长命令执行期间用户看不到任何中间进度（BUG-10
 * 的意图未真正生效）；② 进度被排到 `tool_end` 之后，与结果行顺序颠倒；
 * ③ 前端 500ms 节流后只剩最早一条（如 10%）永久留在消息块里。
 * 改为执行期边收边取（事件驱动唤醒，无轮询），完成后剩余条目直接丢弃。
 */
export interface ToolProgressQueue {
  push(callId: string, percentage: number): void;
  shift(): ToolProgressEvent | undefined;
  /** 等待下一次 push 或 signal（事件驱动，无定时器轮询） */
  waitForChange(): Promise<void>;
  /** 唤醒等待者（工具结束 / abort 收尾） */
  signal(): void;
}

export function createToolProgressQueue(): ToolProgressQueue {
  const items: ToolProgressEvent[] = [];
  let waiter: (() => void) | null = null;
  const wake = () => {
    const w = waiter;
    waiter = null;
    w?.();
  };
  return {
    push(callId, percentage) {
      items.push({ callId, percentage });
      wake();
    },
    shift() {
      return items.shift();
    },
    waitForChange() {
      if (items.length > 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiter = resolve;
      });
    },
    signal: wake,
  };
}

/**
 * 执行期心跳的状态块载荷（纯函数，导出供门禁用例断言文案与 `statusType`）。
 *
 * `statusType` 取 `TOOL_RUNNING`：共享契约里的**内部过渡**值 ⇒ 前端丢弃，
 * 不给聊天区新增任何 UI 噪音（可见性由 `streamMessageToolLoop` 的 5s 心跳负责），
 * 这里只为事件流留下"哪个工具、跑了多久"。
 */
export function buildToolRunHeartbeatStatus(input: {
  running: readonly string[];
  elapsedMs: number;
}): { content: string; statusType: string } {
  const shown = input.running.slice(0, 3).join('、');
  const extra =
    input.running.length > 3 ? ` 等 ${input.running.length} 个` : '';
  const label = shown.length > 0 ? `${shown}${extra}` : '工具';
  const elapsed = Math.round(input.elapsedMs / 1000);
  return {
    content: `⏳ 正在执行 ${label}…（已 ${elapsed} 秒）`,
    statusType: STATUS_TYPE.TOOL_RUNNING,
  };
}

/** M3-T3.2：并发批次项——isConcurrencySafe 工具执行延迟到 flush（Promise.all） */
export interface ParallelBatchItem {
  tc: ToolCallEntry;
  run: () => Promise<ToolResult>;
  remainingToolCalls: Array<{
    id: string;
    name: string;
    arguments: unknown;
  }>;
}

/** 工具结果后处理 / 循环守卫所需的宿主循环状态（最小结构面，避免入参整型 `ReActToolLoopState`） */
export interface ToolResultPostProcessLoopState {
  hasExternalFetchActivity?: boolean;
  toolTurnCount: number;
  loopDetected: { detector: string; message: string } | null;
  completedToolNames: string[];
  totalCompletedToolCount: number;
  completedToolCallIds: string[];
  assistantMessage: Message | null;
  llmCallCount: number;
}

/** `ToolResultPostProcess` 的宿主依赖（全部 getter/闭包：宿主状态在 run 期内可变） */
export interface ToolResultPostProcessDeps {
  getCtx: () => ToolLoopContext;
  getLoopState: () => ToolResultPostProcessLoopState;
  /** B3 模块 `streamingLlm` 读取（工具轮 assistant 消息 id） */
  getActiveToolRoundMessageId: () => string;
  /** 基类 `steeringQueue` 入队（保持 `[STEERING]` 注入语义） */
  pushSteering: (text: string) => void;
  /** 基类 `completedWork` 读取（跨轮"已完成工作"摘要，供熔断收尾呈现） */
  getCompletedWork: () => string[];
  /** todo 登记（宿主 `_recordPendingTodo` 薄壳，转调 B1 模块） */
  recordPendingTodo: (todoData: TodoBlockData) => void;
  /**
   * 2026-12-07：重读守卫连续触发（同一资源第 2 次、或第 2 个资源达阈值）⇒ 请求宿主收敛。
   * 宿主实现为 `ReActLoop.requestForceConverge()`（限制剩余轮次 → 文字总结收尾）。
   */
  requestForceConverge?: (reason: string) => void;
}

/**
 * 工具结果后处理 / 循环守卫（C3）。
 *
 * 2026-10-05 纯搬迁自 `chat/ReActToolLoop.ts`（文件规模债拆分 B4，见
 * `.trae/specs/file-size-debt-partition-plan.md` §19.3）——方法体、注释、日志文案逐字保留，
 * 仅将宿主状态改为经 `ToolResultPostProcessDeps` 的 getter/闭包读取。
 */
export class ToolResultPostProcess {
  /** P3-6（2026-09-02）：文件产出循环判定阈值——同内容骨架文件 ≥3 个即视为重复产出循环 */
  private static readonly FILE_WRITE_LOOP_THRESHOLD = 3;
  /** P3-6：内容骨架长度（取内容前 N 字符比较，覆盖 HTML/文档模板开头一致性） */
  private static readonly FILE_CONTENT_HEAD_LENGTH = 200;
  /** BUG-05（2026-09-16）：重读收敛阈值——同一资源（文件/搜索 pattern）被非连续重读数次即注入强制收尾 steering */
  private static readonly READ_REEXPLORE_STEER_THRESHOLD = 5;

  /**
   * P3-6（2026-09-02）：文件产出循环检测（根治"换文件名反复写相似文件"死循环）。
   * 记录会话内已写入文件（path + 内容骨架），配合 FILE_WRITE_LOOP_THRESHOLD 判定。
   */
  private readonly writtenFiles: Array<{ path: string; contentHead: string }> =
    [];
  /** 文件产出循环已注入 steering（每会话仅 1 次，避免反复打扰） */
  private fileWriteLoopPrompted = false;
  /** BUG-05（2026-09-16）：重读收敛——被重读/重搜资源 → 累计次数（键 = 工具名:资源） */
  private readReExploreCounts = new Map<string, number>();
  /**
   * 2026-12-07：每个资源上次注入 steering 时的累计次数（阈值 5 ⇒ 5/10/15… 递增提示）。
   * 旧实现用**每轮只提示一次**的全局标记，首次提示后同一资源可无限重读。
   */
  private readReExploreLastSteerAt = new Map<string, number>();
  /** 2026-12-07：本 run 的重读 steering 次数；第 2 次 ⇒ 请求强制收敛 */
  private readReExploreSteerCount = 0;
  /**
   * F8（2026-10-27）：每次重读计数开始时的"已完成工作"条数基线。
   *
   * Liri 报告 P2-2：重读守卫只按**累计次数**判定 ⇒ 长任务里"边做边查"（持续产出文件、
   * 同时回看同一份源码）也会在累计 5 次时被判空转。现改为**增量进展**判据：
   * 期间只要有新产物（`completedWork` 增长），就重置该资源的重读计数。
   */
  private readReExploreArtifactBaseline = new Map<string, number>();

  constructor(private readonly deps: ToolResultPostProcessDeps) {}

  /**
   * run 级复位（宿主 `resetRunState()` 调用，2026-12-11）。
   *
   * 这些台账/标记在生产路径随"每条消息新建 loop 实例"天然归零；复用实例（batch / 续跑缓存）
   * 若保留，最严重的是 `readReExploreSteerCount` 与各资源的累计次数：新一段**首轮**读到
   * 上一段已累计 ≥5 次的文件，就会立即注入"反复读取同一资源"并 `requestForceConverge`
   * ⇒ 新任务在 1–2 轮内被强制收尾（归因还会写成 `read_reexplore`）。
   * 同理 `writtenFiles` / `fileWriteLoopPrompted` 会让新一段误判"重复产出循环"或永久静音。
   */
  resetRunState(): void {
    this.writtenFiles.length = 0;
    this.fileWriteLoopPrompted = false;
    this.readReExploreCounts.clear();
    this.readReExploreLastSteerAt.clear();
    this.readReExploreArtifactBaseline.clear();
    this.readReExploreSteerCount = 0;
  }

  /**
   * M2（2026-09-01 P1）：等待工具执行，同时响应 abort signal。
   *
   * 背景：工具循环挂起在 await 工具执行（如 grep 全项目 83s）时，generator.return()
   * 无法中断挂起的 await → 旧流互斥锁无法释放 → 后续同一会话请求 acquire 30s 超时。
   * 方案：Promise.race 让 abort 时立即返回 fallback（工具显示"已中止"），
   * 生成器得以继续/退出 → finally 释放锁。
   */
  async _raceToolAbort<T>(
    run: () => Promise<T>,
    fallback: () => T
  ): Promise<T> {
    const sig = this.deps.getCtx().abortSignal;
    if (!sig) return run();
    if (sig.aborted) return fallback();
    const abortP = new Promise<T>((resolve) => {
      sig.addEventListener('abort', () => resolve(fallback()), { once: true });
    });
    return Promise.race([run(), abortP]);
  }

  /**
   * 执行期透传工具进度（2026-12-02）。
   *
   * 工具运行期间`onProgress` 把百分比推入队列，本方法在**等待执行结果的同时**
   * 边收边 `yield tool_progress`，因此进度能真正实时到达前端（长命令不再"看起来卡住"）。
   * 工具结束后**丢弃**未消费的进度：完成后再补发只会产生"结果之后又冒出一条 10%"
   * 的时间线错序，并被前端节流保留成永久残留（真实缺陷：`工具执行中 10%` 落盘）。
   */
  async *_pumpProgress<T>(
    run: Promise<T>,
    queue: ToolProgressQueue,
    runningTools: readonly string[] = []
  ): AsyncGenerator<ReActEvent, T> {
    let settled = false;
    const markSettled = () => {
      settled = true;
      queue.signal();
    };
    void run.then(markSettled, markSettled);
    // 2026-12-12：执行期心跳（见 `_startToolRunHeartbeat`）——只对**还在跑**的轮次留痕
    const stopHeartbeat = this._startToolRunHeartbeat(runningTools);
    try {
      while (!settled) {
        const item = queue.shift();
        if (item) {
          yield {
            type: 'tool_progress',
            callId: item.callId,
            progress: item.percentage,
          };
          continue;
        }
        await queue.waitForChange();
      }
      // 完成后丢弃剩余进度（进度只在执行中有意义）
      while (queue.shift()) {
        // no-op
      }
      return await run;
    } finally {
      stopHeartbeat();
    }
  }

  /**
   * 2026-12-12（真机 `session_mxj8qy66e02e6b018f`）：工具执行期**事件流留痕**。
   *
   * 事件流实证：`assistant/tool_call → tool/result` 之间静默 93.5s（t3）与 127.4s（t11），
   * 其中零事件 —— 复盘时无法区分"工具在跑"与"进程挂了"。
   *
   * 与既有两层心跳**分工**（CS01：不重复造"可见性"）：
   * - `streamMessageToolLoop` 5s `execution_phase` chunk：前端进度/步骤（不落库）；
   * - 编排器 45s `status` chunk：SSE 活性（不落库）；
   * - 本方法：`assistant/status` + `TOOL_RUNNING`（内部过渡值 ⇒ 前端丢弃，无 UI 噪音），
   *   只为 events.jsonl 留下"哪个工具、跑了多久"。
   *
   * 写失败不影响工具执行（诊断用途，不阻断）。
   */
  private _startToolRunHeartbeat(running: readonly string[]): () => void {
    const ctx = this.deps.getCtx();
    const append = ctx.appendStreamEvent;
    if (!append) return () => {};
    const startedAt = Date.now();
    const timer = setInterval(() => {
      void Promise.resolve(
        append(ctx.session.id, {
          type: 'assistant/status',
          schemaVersion: 1,
          seq: 0,
          time: Date.now(),
          sessionId: ctx.session.id,
          data: buildToolRunHeartbeatStatus({
            running,
            elapsedMs: Date.now() - startedAt,
          }),
        })
      ).catch(() => {
        // @ignore-catch — 心跳失败不阻断工具轮（诊断用途）
      });
    }, TOOL_RUN_HEARTBEAT_MS);
    // 心跳不得持有进程存活（工具执行本身有 pending promise / IO 保活）
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * M3-T3.2（2026-08-31）：flush 并发批次——Promise.all 批量执行并发安全工具，
   * 结果按调用顺序统一后处理（_postProcessToolResult），保证 tool/result 消息、
   * 检查点与进度事件的顺序与串行路径一致。
   */
  async *_flushParallelBatch(
    batch: ParallelBatchItem[],
    results: ToolResultEntry[],
    processedResults: Array<{
      normalizedToolCall: ToolCall;
      result: ToolResult;
    }>,
    progressQueue: ToolProgressQueue
  ): AsyncGenerator<ReActEvent, void> {
    enterPhase('toolround:execute');
    try {
      if (batch.length === 0) return;
      const items = batch.slice(); // 快照——batch.length=0 会清空原数组，items 必须独立引用
      batch.length = 0;
      logger.info('reactToolLoop:parallel_batch_execute', {
        sessionId: this.deps.getCtx().session.id,
        batchCount: items.length,
        tools: items.map((i) => i.tc.name),
        // S5（2026-12-12）：批次超过上限 ⇒ 按调用顺序排队（不是全部同时起飞）
        maxParallel: MAX_PARALLEL_TOOL_CALLS,
      });
      // 2026-09-01 P1：abort 时不再等待长工具（Promise.all 不可中断），
      // 立即以"已中止"错误结果 fallback，释放生成器/互斥锁。
      // 2026-12-02：执行期间用 _pumpProgress 实时透传进度（不再等 Promise.all 结束后补发）。
      // S5（2026-12-12）：无上界的 Promise.all 收敛为有界并发池（结果顺序 / abort 语义不变）。
      const toolResults = yield* this._pumpProgress(
        this._raceToolAbort(
          () =>
            runToolCallsWithLimit(
              items,
              (item) => item.run(),
              MAX_PARALLEL_TOOL_CALLS
            ),
          () => items.map((i) => buildAbortedToolResult(i.tc))
        ),
        progressQueue,
        // 2026-12-12：心跳正文要能指出"在跑哪些工具"
        items.map((i) => i.tc.name)
      );
      for (let i = 0; i < items.length; i++) {
        const out = yield* this._postProcessToolResult(
          items[i].tc,
          toolResults[i],
          items[i].remainingToolCalls
        );
        if (out) {
          results.push(out.resultEntry);
          if (out.todoData) this.deps.recordPendingTodo(out.todoData);
          processedResults.push(out.processedEntry);
        }
      }
    } finally {
      exitPhase('toolround:execute');
    }
  }

  /**
   * BUG-05（2026-09-16）：重读数收敛。修复"35 分钟空转"——agent 非连续反复
   * 重读/重搜同一批文件或 pattern，每次都"再看一眼"却无新产出，且因交错调用
   * 逃过了 generic_repeat（只判与上一轮**连续**相同）与 ping_pong（只判双工具交替）。
   * 判定：读类工具（read/search/grep/glob 等，排除写/改类）对同一资源累计重访
   * ≥ READ_REEXPLORE_STEER_THRESHOLD → 注入一次 [STEERING] 强制收尾（非硬熔断，
   * 不误伤正常深度探索），由模型自纠收敛。
   * 串行/并行路径共用（在 _postProcessToolResult 中与 _detectFileWriteLoop 并列）。
   */
  private _detectReadReExplore(tc: ToolCallEntry): void {
    const name = tc.name;
    const inp = (tc.input ?? {}) as Record<string, unknown>;
    const isShell = name === 'bash' || name === 'BashTool';
    let resource: string | undefined;

    if (isShell) {
      // 2026-12-07（真机 `session_mxd9pwvi7a66313739`）：只读 shell（dir/where/findstr…）
      // 同样会重复执行；旧实现把整个 bash 排除 ⇒ 222 次只读 bash 完全不计入重读判定。
      // 写/执行类 shell 仍不纳入（避免把"反复构建/运行"误判为重读）。
      const command = typeof inp.command === 'string' ? inp.command : undefined;
      if (!command || !checkCompoundReadOnly(command).allowed) return;
      resource = command.replace(/\s+/g, ' ').trim();
    } else {
      // 写/改/执行类工具排除：避免把"反复编辑同一文件/重复运行"误判为"重读"
      if (
        /(write|edit|create|delete|remove|save|append|apply|run|exec|bash)/i.test(
          name
        )
      )
        return;
      // 只关心读/搜/列目录类工具
      if (!/(read|grep|glob|search|view|list|explore|cat|open)/i.test(name))
        return;

      // 取"被重读的资源"签名：文件路径或搜索 pattern（读类工具的核心是资源本身）
      resource =
        (typeof inp.file_path === 'string' ? inp.file_path : undefined) ??
        (typeof inp.path === 'string' ? inp.path : undefined) ??
        (typeof inp.pattern === 'string' ? inp.pattern : undefined) ??
        (typeof inp.query === 'string' ? inp.query : undefined);
      if (!resource) return;
    }

    // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：key 必须包含**分页/检索参数**。
    // 旧实现只按 `工具名:路径` 计数 ⇒ 同一 PDF 的 16 次不同 offset 读取（1/41/120/1600/300/600…）
    // 被累计成"同一资源重读 5 次"，注入"未获得新结论"的错误收敛提示。
    // 只有**参数完全相同**的读取才算重读；分页推进是正常探索。
    const paginationKey = isShell
      ? ''
      : [
          typeof inp.offset === 'number' ? `offset=${inp.offset}` : '',
          typeof inp.limit === 'number' ? `limit=${inp.limit}` : '',
          typeof inp.page === 'number' ? `page=${inp.page}` : '',
          typeof inp.pageRange === 'string' ? `pageRange=${inp.pageRange}` : '',
          typeof inp.outputMode === 'string' ? `mode=${inp.outputMode}` : '',
          typeof inp.include === 'string' ? `include=${inp.include}` : '',
        ]
          .filter(Boolean)
          .join('|');
    const key = paginationKey
      ? `${name}:${resource}|${paginationKey}`
      : `${name}:${resource}`;

    // F8：期间有新产物 ⇒ 属"边做边查"，重置该资源的计数（不判空转）
    const artifactCount = this.deps.getCompletedWork().length;
    const baseline = this.readReExploreArtifactBaseline.get(key);
    if (baseline === undefined) {
      this.readReExploreArtifactBaseline.set(key, artifactCount);
    } else if (artifactCount > baseline) {
      this.readReExploreArtifactBaseline.set(key, artifactCount);
      this.readReExploreCounts.set(key, 0);
      this.readReExploreLastSteerAt.delete(key);
      logger.info('reactToolLoop:read_reexplore_reset_by_progress', {
        sessionId: this.deps.getCtx().session.id,
        toolName: name,
        resource,
        artifacts: artifactCount,
      });
      return;
    }

    const count = (this.readReExploreCounts.get(key) ?? 0) + 1;
    this.readReExploreCounts.set(key, count);
    const threshold = ToolResultPostProcess.READ_REEXPLORE_STEER_THRESHOLD;
    if (count < threshold) {
      return;
    }
    // 2026-12-07：按资源递增提示（5/10/15…），不再"每轮只提示一次"。
    const lastSteered = this.readReExploreLastSteerAt.get(key) ?? 0;
    if (count - lastSteered < threshold) {
      return;
    }

    this.readReExploreLastSteerAt.set(key, count);
    this.readReExploreSteerCount += 1;
    // 2026-10-19：文案去掉「直接向用户交付最终结论」这一"收尾"指向——长任务中该措辞
    // 会被当作结束本轮的许可（实测会话 session_mve0gkth422d248037 多次据此停下，
    // 用户被迫反复回「继续」）。保留"停止重复读取"的本意，但允许在末尾继续推进。
    this.deps.pushSteering(
      `你已反复读取/搜索同一资源（${name}: ${resource}，累计 ${count} 次）未获得新结论。` +
        '请立即收敛：不要重复读取/搜索相同的文件或模式；' +
        '优先基于已掌握的信息推进任务（信息已足够就直接产出交付物）；' +
        '若仍有未完成的步骤，请先说明具体未决问题，再改用不同位置/参数的读取继续执行。'
    );
    logger.warn('reactToolLoop:read_reexplore_detected', {
      sessionId: this.deps.getCtx().session.id,
      toolName: name,
      resource,
      count,
      toolTurn: this.deps.getLoopState().toolTurnCount,
    });
    // 2026-12-07：同一资源第 2 次触发（或第 2 个资源触发）⇒ 宿主强制收敛（限制剩余轮次）。
    if (this.readReExploreSteerCount >= 2) {
      this.deps.requestForceConverge?.('read_reexplore');
    }
  }

  /**
   * P3-6（2026-09-02）：文件产出循环检测——模型反复写"相似内容/不同文件名"文件不收敛。
   *
   * 实测：deepseek-v4-flash 连续 14+ 轮 file_write 生成 AI-Agent 日报 HTML，文件名每次微调
   * （AI-Agent-日报/技术日报/前沿动态日报...）→ P15 的 file_path+contentLength 签名永不重复
   * → no_progress 熔断失效，每轮 40s+5000 tokens 白白消耗。判定：内容骨架相同（HTML/文档
   * 模板开头一致）的文件 ≥3 个 → 视为重复产出循环，注入 [STEERING] 强制收尾（非硬熔断）。
   * 串行路径（非并发安全工具）与并行批处理（_postProcessToolResult）共用本方法。
   */
  _detectFileWriteLoop(tc: ToolCallEntry): void {
    if (
      tc.name !== 'file_write' &&
      tc.name !== 'FileWriteTool' &&
      tc.name !== 'write_file' &&
      tc.name !== 'file_edit' &&
      tc.name !== 'FileEditTool' &&
      tc.name !== 'edit_file'
    ) {
      return;
    }
    const inp = (tc.input ?? {}) as Record<string, unknown>;
    const fp =
      typeof inp.file_path === 'string'
        ? inp.file_path
        : typeof inp.path === 'string'
          ? inp.path
          : '';
    if (!fp) return;
    const content = typeof inp.content === 'string' ? inp.content : '';
    const contentHead = content.slice(
      0,
      ToolResultPostProcess.FILE_CONTENT_HEAD_LENGTH
    );
    const existing = this.writtenFiles.find((w) => w.path === fp);
    if (existing) {
      existing.contentHead = contentHead;
    } else {
      this.writtenFiles.push({ path: fp, contentHead });
    }
    if (
      this.fileWriteLoopPrompted ||
      this.deps.getLoopState().loopDetected ||
      this.writtenFiles.length < ToolResultPostProcess.FILE_WRITE_LOOP_THRESHOLD
    ) {
      return;
    }
    const sameHeadCount = this.writtenFiles.filter(
      (w) => w.contentHead === contentHead
    ).length;
    if (sameHeadCount < ToolResultPostProcess.FILE_WRITE_LOOP_THRESHOLD) return;
    this.fileWriteLoopPrompted = true;
    const paths = this.writtenFiles.map((w) => w.path).join('、');
    this.deps.pushSteering(
      `你已成功写入 ${this.writtenFiles.length} 个文件（${paths}），其中多个文件内容结构相同。` +
        '如果任务已产出所需文件，请立即停止生成新文件，直接用文字向用户交付最终总结' +
        '（说明已生成的文件、核心内容与使用方式）；若需要调整，请用 file_edit 修改已有文件，不要新建文件。'
    );
    logger.warn('reactToolLoop:file_write_loop_detected', {
      sessionId: this.deps.getCtx().session.id,
      writtenFiles: this.writtenFiles.length,
      sameHeadCount,
      paths,
      toolTurn: this.deps.getLoopState().toolTurnCount,
    });
  }

  /**
   * M3-T3.2（2026-08-31）：标准工具执行的统一后处理。
   *
   * 提取自 act 标准执行段（onToolCall end / 结果注册 / 落盘 / 检查点），
   * 供串行执行与并发批次共用——保证并发工具的结果落盘与检查点按调用顺序一致。
   * 进度已改由 `_pumpProgress` 在执行期实时产出；本方法只 return 后处理产物。
   */
  private async *_postProcessToolResult(
    tc: ToolCallEntry,
    toolResult: ToolResult,
    remainingToolCalls: Array<{
      id: string;
      name: string;
      arguments: unknown;
    }>
  ): AsyncGenerator<
    ReActEvent,
    {
      resultEntry: ToolResultEntry;
      processedEntry: { normalizedToolCall: ToolCall; result: ToolResult };
      todoData?: ReturnType<typeof extractTodoData>;
    }
  > {
    // P10（2026-09-01）：标记外部获取/技能探索活动——供无 todo 时的动态轮次扩容。
    if (EXTERNAL_FETCH_TOOLS.has(tc.name)) {
      this.deps.getLoopState().hasExternalFetchActivity = true;
    }
    // P3-6（2026-09-02）：文件产出循环检测（串行/并行路径共用）
    this._detectFileWriteLoop(tc);
    // BUG-05（2026-09-16）：重读/重搜收敛（串行/并行路径共用）
    this._detectReadReExplore(tc);
    // P7（2026-09-01）：跨轮收集"已完成工作"摘要——组合任务熔断（no_progress）时，
    // 已完成子任务（如知识库保存）的结果必须呈现给用户，不能随熔断一起丢失。
    // P12（2026-09-01）：created/skipped 统一为"已保存到知识库"，按 title 去重——
    // 此前 created（"已保存"）与 skipped（"已在知识库中"）文案不同导致同一文档
    // 列两条，且模型微调换 title 产生多条重复，用户看到的汇报混乱。
    if (
      tc.name === 'knowledge_save' &&
      !toolResult.error &&
      toolResult.result
    ) {
      const detail = toolResult.result as {
        title?: string;
        action?: string;
      };
      if (detail.title) {
        const done = `已保存到知识库：《${detail.title}》`;
        const completedWork = this.deps.getCompletedWork();
        if (!completedWork.includes(done)) {
          completedWork.push(done);
        }
      }
    }
    // P15（2026-09-01）：跨轮收集"已生成/更新文件"——模型多轮 file_write 同一文件
    // 被 no_progress 熔断时（增量完善模式，content 前 200 字符相同误判无进展），
    // 已写入的文件必须呈现给用户，不能随熔断一起丢失。
    if (
      (tc.name === 'file_write' ||
        tc.name === 'FileWriteTool' ||
        tc.name === 'write_file' ||
        tc.name === 'file_edit' ||
        tc.name === 'FileEditTool' ||
        tc.name === 'edit_file') &&
      !toolResult.error
    ) {
      const inp = (tc.input ?? {}) as Record<string, unknown>;
      const fp =
        typeof inp.file_path === 'string'
          ? inp.file_path
          : typeof inp.path === 'string'
            ? inp.path
            : '';
      if (fp) {
        const done = `已生成/更新文件：${fp}`;
        const completedWork = this.deps.getCompletedWork();
        if (!completedWork.includes(done)) {
          completedWork.push(done);
        }
      }
    }

    // 2026-12-02：进度改由 `_pumpProgress` 在执行期实时产出；完成后不再补发
    // （补发会让 `工具执行中 N%` 排到结果之后，并被前端节流保留成永久残留）。

    // 遗漏 2（2026-08-14 复查）：审批等待态判定提前（原 L381 重复计算，现合并）。
    // 审批等待工具不触发 onToolCall('end')——否则 CoreAPIImpl 误发 "✅ Tool completed"、
    // 前端聚合把审批中工具计入 completed++（显示 "2/3 完成"），与 pendingApproval 徽标矛盾。
    const isPendingApproval = isPendingApprovalPayload(toolResult.result);

    const rawResultJson = safeStringify(toolResult.result);
    const resultMessage = toolResult.error
      ? `失败: ${toolResult.error.slice(0, 200)}`
      : `成功: ${rawResultJson.slice(0, 200)}`;
    // 排查锚点：工具执行结果默认可见。失败用 WARN（circuit_breaker 触发时必须能
    // 看到每轮失败原因），成功用 INFO（避免 DEBUG 默认不可见导致排查断链）。
    const toolStatus = toolResult.error ? 'failed' : 'success';
    if (toolResult.error) {
      logger.warn('reactToolLoop:onToolCall end', {
        sessionId: this.deps.getCtx().session.id,
        toolName: tc.name,
        toolCallId: tc.id,
        status: toolStatus,
        detail: resultMessage,
        onToolCallRegistered: !!this.deps.getCtx().onToolCall,
        pendingApproval: isPendingApproval,
      });
    } else {
      // P2-1（2026-11-04）：成功路径降 debug —— 每轮一行汇总见 `reactToolLoop:round summary`。
      logger.debug('reactToolLoop:onToolCall end', {
        sessionId: this.deps.getCtx().session.id,
        toolName: tc.name,
        toolCallId: tc.id,
        status: toolStatus,
        detail: resultMessage,
        onToolCallRegistered: !!this.deps.getCtx().onToolCall,
        pendingApproval: isPendingApproval,
      });
    }
    if (!isPendingApproval) {
      this.deps.getCtx().onToolCall?.('end', tc.name, tc.id, {
        ok: !toolResult.error,
        message: resultMessage,
        result: toolResult.result,
      });
    }

    // 工具结果注册表 + 循环检测记录 + 心跳进度数据（5）
    try {
      this.deps
        .getCtx()
        .toolResultRegistry.storeResult(
          this.deps.getCtx().session.id,
          tc.id,
          tc.name,
          tc.input,
          { result: toolResult.result, error: toolResult.error },
          this.deps
            .getCtx()
            .toolResultRegistry.getCurrentRound(this.deps.getCtx().session.id)
        );
      this.deps
        .getCtx()
        .loopDetector.recordToolCallOutcome(
          tc.name,
          tc.input,
          toolResult.result,
          toolResult.error
        );
    } catch {
      // 注册/记录失败不影响执行
    }

    // B. 工具结果消息落盘（对齐旧类 _executeToolRound L673-680）
    // P1-4（2026-08-23）：metadata 携带 parentMessageId（= 归属 assistant 消息 id，G1/N6/A2），
    // convertMessage 的 tool 分支据此生成 tool/result.messageId。
    // T2.3（2026-08-23）：metadata 携带 callSeq（= tool_call 事件 seq，A1③ 闭环）——
    // streamMessageFlow 在写 assistant/tool_call 事件时填充 toolCallSeqMap，
    // convertMessage tool 分支据此直读生成 tool/result.callSeq，不再依赖 _toolCallSeqMap 回填。
    const toolCallSeqMap = this.deps.getCtx().toolCallSeqMap;
    // S2-b-1（3b 修复）：审批前置的调用没有 `tool_start` ⇒ 缺 `assistant/tool_call` 事件，
    // 挂起点 seq 因此取不到（真机 20/20 `turn/end.suspendedAtCallSeq` 为空）。
    // 此处补写一次：续跑**重放**的调用跳过（原回合已写过，避免重复工具卡）。
    if (
      isPendingApproval &&
      !this.deps.getCtx().replayedCallIds?.has(tc.id) &&
      !toolCallSeqMap?.has(tc.id)
    ) {
      try {
        const appended = await this.deps
          .getCtx()
          .appendStreamEvent?.(this.deps.getCtx().session.id, {
            type: 'assistant/tool_call',
            schemaVersion: 1,
            seq: 0,
            time: Date.now(),
            sessionId: this.deps.getCtx().session.id,
            data: {
              toolCallId: tc.id,
              name: tc.name,
              args: tc.input ?? {},
              messageId:
                this.deps.getLoopState().assistantMessage?.id ??
                this.deps.getActiveToolRoundMessageId(),
              callSeq: 0,
            },
          });
        if (appended?.ok) toolCallSeqMap?.set(tc.id, appended.tailSeq);
      } catch {
        // @ignore-catch — 事件补写失败不阻断工具轮（CS03）
      }
    }
    const toolResultMsg = this.deps
      .getCtx()
      .messageService.createToolResultMessage(toolResult, {
        sessionId: this.deps.getCtx().session.id,
        metadata: {
          ...(toolResult.metadata as Record<string, unknown> | undefined),
          parentMessageId:
            this.deps.getLoopState().assistantMessage?.id ??
            this.deps.getActiveToolRoundMessageId(),
          ...(toolCallSeqMap?.has(tc.id)
            ? { callSeq: toolCallSeqMap.get(tc.id) }
            : {}),
        },
      });
    // S0（2026-12-11）：只 emit 投影事件（工具结果的写盘细节归订阅者）
    void this.deps.getCtx().emitMessageProjection({
      type: 'message/append',
      sessionId: this.deps.getCtx().session.id,
      message: toolResultMsg,
    });

    // G. 流式检查点（对齐旧类 L707-724）：断点续跑依赖此数据
    if (!this.deps.getLoopState().completedToolNames.includes(tc.name)) {
      this.deps.getLoopState().completedToolNames.push(tc.name);
    }
    this.deps.getLoopState().totalCompletedToolCount++;
    if (!isPendingApproval) {
      this.deps.getLoopState().completedToolCallIds.push(tc.id);
    }
    try {
      await this.deps.getCtx().streamingCheckpoint.onToolCompleted({
        newMessagesSinceLastCheckpoint: [
          this.deps.getLoopState().assistantMessage,
          toolResultMsg,
        ],
        messagesSnapshot: this.deps.getCtx().session.messages.slice(),
        currentToolCalls: remainingToolCalls,
        completedToolCallIds: [
          ...this.deps.getLoopState().completedToolCallIds,
        ],
        generatorState: {
          toolTurnCount: this.deps.getLoopState().toolTurnCount,
          llmCallCount: this.deps.getLoopState().llmCallCount,
        },
        metadata: { model: this.deps.getCtx().options?.model },
        sessionState: this.deps.getCtx().session.state,
      });
    } catch {
      // 流式检查点失败不影响执行（@ignore-catch）
    }

    const resultEntry: ToolResultEntry = buildExecutedToolResultEntry(
      tc,
      toolResult
    );
    // todo chunk 数据：工具结果含 _todoData 时收集（对齐旧类 _executeToolRound extractTodoData）
    const todoData = extractTodoData(toolResult);
    const processedEntry = {
      normalizedToolCall: {
        id: tc.id,
        name: tc.name,
        arguments: tc.input,
      },
      result: toolResult,
    };
    return { resultEntry, processedEntry, todoData: todoData ?? undefined };
  }
}

/** 一次工具轮累积的两份记录（对外结果流 / 下一轮消息回填） */
export interface ToolRoundResults {
  results: ToolResultEntry[];
  processedResults: Array<{ normalizedToolCall: ToolCall; result: ToolResult }>;
}

/**
 * Q5（2026-11-30，真机 `session_mx1oo7p87e3cdfc741`）：**中止**（abort signal）的工具结果。
 *
 * 串行 / 并行两条 abort fallback 共用本构造（CS01）：中止不是工具失败
 *（`status='aborted'` + `failureKind='aborted'`），熔断分型与事件/UI 都不把它当"命令失败"。
 */
export function buildAbortedToolResult(tc: { id: string; name: string }): {
  toolCallId: string;
  toolName: string;
  error: string;
  failureKind: 'aborted';
} {
  return {
    toolCallId: tc.id,
    toolName: tc.name,
    error: '工具执行被中止（会话停止，abort signal）',
    failureKind: 'aborted',
  };
}

/**
 * 单次工具执行结果 → `ToolResultEntry`（**唯一构造点**，串行 / 并行两条路径共用）。
 *
 * LRO-09（2026-10-26）要求 `failureKind` 一路透传。P0-3（2026-11-06）取证：串行路径
 * （`ReActToolLoop.act`）内联构造时漏了该字段 ⇒ 安全门拦截被 `classifyTurn` 判成
 * `invalid`（烧 `consecutiveInvalidTurns`）而非 `environment_blocked`。收敛为单一构造点后
 * 两条路径的分类口径不再可能漂移（CS01：禁止第二份实现）。
 */
export function buildExecutedToolResultEntry(
  tc: Pick<ToolCallEntry, 'id' | 'name'>,
  toolResult: Pick<ToolResult, 'result' | 'error' | 'failureKind'>
): ToolResultEntry {
  return {
    toolCallId: tc.id,
    name: tc.name,
    // Q5（2026-11-30）：中止是**外部因素**，不是工具失败 —— 用 `status='aborted'` 表达，
    // 让 `classifyTurn()` 按中性处理（`failureKind='aborted'` 同时落盘，供事件/UI 区分）。
    status:
      toolResult.failureKind === 'aborted'
        ? 'aborted'
        : toolResult.error
          ? 'error'
          : 'success',
    // 遗漏 1（2026-08-14 复查）：对象/数组结果（grep/glob/create_project 等经
    // ToolExecutor 返回 result.data 为对象）也下发——否则 tool_end 转换层 result
    // undefined → 前端工具卡片结果区空白。对齐 ToolExecutor.ts 的 JSON.stringify 方案。
    output:
      typeof toolResult.result === 'string'
        ? toolResult.result
        : toolResult.result !== undefined
          ? safeStringify(toolResult.result)
          : undefined,
    error: toolResult.error,
    // LRO-09：上游（权限决策 / 安全门）已给出的分类优先；缺省按「工具自身失败」兜底
    failureKind: resolvePersistedFailureKind(
      toolResult.failureKind,
      Boolean(toolResult.error)
    ),
  };
}

/**
 * 回填一次「调用被跳过」的失败结果（双写 `results` + `processedResults`）。
 *
 * PAIR-FILL（2026-08-30）：被跳过的工具调用**必须**回填失败结果——assistant 消息携带全部
 * tool_calls，若部分调用没有对应的 tool 结果消息，OpenAI 兼容 API 返回 400
 * "tool_calls must be followed by tool messages"（reactLoop:[reasoning] 400 根因）。
 * 与上面 `_postProcessToolResult` 成功路径的 `resultEntry` / `processedEntry` 对称。
 *
 * LRO-09 步骤 1a：由 `ReActToolLoop.act()` 内的 `recordSkippedTool` 闭包纯搬运而来
 * （不新增判定、不改变文案）。
 */
export function recordSkippedToolCall(
  round: ToolRoundResults,
  tc: ToolCallEntry,
  error: string,
  failureKind?: ToolFailureKind,
  /** F6（2026-11-22）：结构化拦截码（写入模型可见结果的 `metadata.reason`） */
  metadata?: Record<string, unknown>
): void {
  round.results.push({
    toolCallId: tc.id,
    name: tc.name,
    status: 'error',
    error,
    failureKind,
  });
  round.processedResults.push({
    normalizedToolCall: {
      id: tc.id,
      name: tc.name,
      arguments: tc.input,
    },
    result: {
      toolCallId: tc.id,
      toolName: tc.name,
      error,
      ...(failureKind ? { failureKind } : {}),
      ...(metadata ? { metadata } : {}),
    },
  });
}
