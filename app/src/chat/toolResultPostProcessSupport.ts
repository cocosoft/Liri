/**
 * ToolResultPostProcess 纯辅助类型/函数（P2 切片 10 / issue #1437 自 toolResultPostProcess.ts 抽出）
 */
import type { ToolCallEntry, ToolResultEntry } from '@modules/query';
import type {
  ToolCall,
  ToolFailureKind,
  ToolResult,
} from '@modules/session/types/tool.js';
import type { Message } from '@modules/session/types/message.js';
import type { ToolLoopContext } from './ToolLoopRunner.js';
import { resolvePersistedFailureKind } from './services/toolFailureText';
import type { TodoBlockData } from '@openliri/service/runtime/api/todo-types';
import { getLogger } from '@openliri/infra/monitoring';
import { STATUS_TYPE } from '@shared/types/status-types';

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
