/**
 * reactEventsToChunks — ReActEvent → ChatStreamChunk 事件转换层（M1a）
 *
 * 骨架 run() 产出抽象的 ReActEvent，生产调用点（streamMessageFlow）需要
 * ChatStreamChunk。本函数把 ReActEvent 映射为 0..N 个 ChatStreamChunk，
 * 迁移期间作为新旧循环的薄适配层（M2 双跑对比的转换基准）。
 */

import { STATUS_TYPE } from '@shared/types';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';
import type { ReActEvent } from '@modules/query';
import { describeConvergeReason } from './forcedConvergeNotice.js';
// 状态机方案 阶段 2.2（2026-10-12）：工具调用状态改走**常量**（唯一事实源 = `execution/types.ts`）——
// 消除本层 `'running'` / `'completed'` / `'failed'` 裸字面量（G14 残留，CS02）。
import {
  TOOL_CALL_INITIAL_STATUS,
  TOOL_CALL_COMPLETED_STATUS,
  TOOL_CALL_FAILED_STATUS,
} from '@openliri/service/execution';

/**
 * BUG-10 审查补充（2026-08-23）：tool_progress 透传节流。
 * 同 callId 500ms 内只发一次 status chunk，防止高频 progress 事件刷屏
 * （日志/轨迹面板）。tool_end 时清理记录，避免 Map 累积。
 */
const PROGRESS_THROTTLE_MS = 500;
const _progressThrottle = new Map<string, number>();

export function reactEventsToChunks(
  event: ReActEvent,
  sessionId: string
): ChatStreamChunk[] {
  switch (event.type) {
    case 'reasoning_start':
      return [
        {
          type: 'status',
          content: '思考中',
          sessionId,
          statusType: STATUS_TYPE.AI_THINKING,
        },
      ];

    case 'reasoning_delta':
      return event.text
        ? [
            {
              type: 'text',
              content: event.text,
              sessionId,
              messageId: event.messageId,
              // O2-4：透传"正文取代"标记（续接/重试轮 ⇒ 前端从零重建，与落盘同源）
              ...(event.replace ? { replace: true } : {}),
            },
          ]
        : [];

    case 'thinking_delta':
      return event.content
        ? [
            {
              type: 'thinking',
              content: event.content,
              sessionId,
              messageId: event.messageId,
            },
          ]
        : [];

    case 'phase':
      // TAORLoop 阶段事件：内部语义（runLogger/checkpoint），无前端 chunk 映射
      return [];

    case 'reasoning_end':
      // M4（方案 A）：文本已由 reasoning_delta 逐 chunk 增量输出，此处不再重复输出
      // （A-path 首轮 text 为空也无输出）；result 仅用于内部（工具调用/终止原因）
      return [];

    case 'acting_start':
      return [
        {
          type: 'status',
          content: `执行 ${event.toolCount} 个工具调用`,
          sessionId,
        },
      ];

    case 'tool_start':
      // P0-1（2026-08-14）：携带工具参数（event.input），前端 ToolCallGroup 展示"人话"摘要。
      // 修复 M1 迁移后 arguments 恒为空 → 用户看不到工具执行了什么。
      return [
        {
          type: 'tool_call',
          content: '',
          sessionId,
          messageId: event.messageId,
          toolCall: {
            id: event.callId,
            name: event.name,
            arguments: event.input ?? {},
            status: TOOL_CALL_INITIAL_STATUS,
          },
        },
      ];

    case 'tool_progress': {
      // BUG-10 修复（2026-08-23）：工具执行中间进度不再丢弃——原 return [] 导致
      // 长命令期间前端看不到任何中间输出、感知"工具卡住"。现映射为 status chunk
      // 透传给前端展示；同 callId 500ms 节流，防止高频 progress 刷屏。
      // 2026-12-02：带结构化 `statusType='tool_progress'` + `toolCallId`——前端据此在
      // 工具完成/消息收尾时清理该瞬态块（不再靠 `工具执行中 N%` 文案匹配，CS02）。
      const now = Date.now();
      const last = _progressThrottle.get(event.callId) ?? 0;
      if (now - last < PROGRESS_THROTTLE_MS) return [];
      _progressThrottle.set(event.callId, now);
      return [
        {
          type: 'status',
          content: `工具执行中 ${Math.round(event.progress)}%`,
          sessionId,
          statusType: STATUS_TYPE.TOOL_PROGRESS,
          toolCallId: event.callId,
        },
      ];
    }

    case 'tool_end': {
      // BUG-10 节流清理：工具结束移除节流记录，避免 Map 累积
      _progressThrottle.delete(event.callId);
      // 更新 tool_start 建卡的状态：completed / failed（对齐旧类 tool_call 完成 chunk）；
      // P0-2（2026-08-14）：补 result（ToolResultEntry.output），前端渲染普通工具执行结果。
      // 失败时另补一条状态提示
      return [
        {
          type: 'tool_call',
          content: '',
          sessionId,
          messageId: event.messageId,
          toolCall: {
            id: event.callId,
            name: event.result.name,
            arguments: {},
            status:
              event.result.status === 'error'
                ? TOOL_CALL_FAILED_STATUS
                : TOOL_CALL_COMPLETED_STATUS,
            // 失败原因直接挂到 toolCall，前端日志面板可精确展示（不再只靠 status block）
            error:
              event.result.status === 'error'
                ? (event.result.error ?? '工具执行失败')
                : undefined,
            // 2026-12-02：结构化失败归因（not_found 等 ≠ 执行失败），供前端区分展示
            ...(event.result.failureKind
              ? { failureKind: event.result.failureKind }
              : {}),
            result:
              event.result.output !== undefined
                ? { success: true, data: event.result.output }
                : undefined,
          },
        },
        ...(event.result.status === 'error'
          ? [
              {
                type: 'status',
                content: event.result.error ?? '工具执行失败',
                sessionId,
                statusType: STATUS_TYPE.TOOL_RETRY,
              } as ChatStreamChunk,
            ]
          : []),
      ];
    }

    case 'acting_end':
      return [];

    case 'iteration_end':
      return [];

    case 'error':
      return [
        {
          type: 'error',
          content: event.message,
          sessionId,
          errorCode: 'UNKNOWN',
        },
      ];

    case 'max_iterations':
      // 2026-12-11（会话 `session_mxhtsz9ea02caf5fca`）：**强制收敛不再冒充轮次上限**。
      // 旧实现在这里无条件渲染「已达到最大工具轮次限制 (N)」——N 是真实上限，收敛发生在
      // 更早的轮次，于是用户/模型/日志互相印证一个错误事实。
      if (event.forceConvergeReason) {
        return [
          {
            type: 'status',
            content:
              `已按收敛策略收尾（${describeConvergeReason(event.forceConvergeReason)}）` +
              (event.iteration !== undefined
                ? `，本轮在第 ${event.iteration} 轮停止`
                : ''),
            sessionId,
            // 2026-12-11：收敛用自己的状态标记（既非完成也非截断；此前借 'truncated'）
            statusType: STATUS_TYPE.CONVERGED,
          },
        ];
      }
      // 对标 openworker/agentscope（2026-09-01）：达上限收尾事件 → status chunk
      // A3（2026-09-05）：补 statusType='truncated'——前端据此区分「完成」与「被截断」，
      // 不再依赖 content 文本（CS02 状态标记；无 statusType 时前端仅展示 content）。
      return [
        {
          type: 'status',
          content: `已达到最大工具轮次限制 (${event.maxIterations})，任务提前收尾`,
          sessionId,
          statusType: STATUS_TYPE.TRUNCATED,
        },
      ];

    case 'aborted':
      return [
        {
          type: 'error',
          content: '已中止',
          sessionId,
          errorCode: 'UNKNOWN',
        },
      ];

    case 'question':
      // v3：交互工具提问 → question chunk（前端 chat-stream-chunk.ts addQuestion 消费）
      return [
        {
          type: 'question',
          content: '',
          sessionId,
          questionData: event.questionData,
        },
      ];

    case 'question_waiting':
      // v3：交互等待心跳，防前端/后端 SSE idle 断连。
      // phase 复用 'implementing'（ExecutionPhaseData.phase 联合类型无 'waiting_interaction'，
      // 加新值会编译报错且需前端同步）；心跳仅用于保活，用 description 区分，前端零改动。
      return [
        {
          type: 'execution_phase',
          content: '正在等待你的回答',
          sessionId,
          executionPhase: {
            phase: 'implementing' as const,
            progress: 0,
            description: '等待用户回答',
            steps: [],
            totalSteps: 0,
          },
        } as ChatStreamChunk,
      ];

    case 'suspension_settled':
      // A1 T5（2026-10-05）：挂起提问 fail-closed 结算 → status chunk（前端**实时**可见，不静默）。
      // statusType 取共享契约值 ⇒ 不在瞬态集合内 ⇒ 前端按既有 status block 渲染（零新 UI）。
      return [
        {
          type: 'status',
          content: event.content,
          sessionId,
          statusType: STATUS_TYPE.SUSPENSION_SETTLED,
        },
      ];

    case 'yielded':
      // 阶段 A（A1-d）：本轮以 sessions_yield 让出 turn。
      // 不产出额外 chunk（语义由 turn/end 的 finishReason='yielded' 承载；
      // 子代理结算后由恢复通路开启新 turn 继续）。
      return [];

    default: {
      // v3：exhaustive check —— ReActEvent 新增类型而漏加 case 时编译报错，防静默丢事件回归
      const _exhaustive: never = event;
      return [];
    }
  }
}
