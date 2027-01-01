// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ToolTimeoutWrapper — 工具执行超时包装器
 *
 * P3（08-09）：从 ChatManager._withToolTimeout 提取为独立函数，
 * 降低 ChatManager 上帝类复杂度。
 */

import crypto from 'crypto';
import { configManager } from '@openliri/infra/config';
// P0-3（#1818）：超时策略单一事实源（默认上限/env 回落/可行动替代提示）
import {
  ABSOLUTE_SHELL_TIMEOUT_CAP_MS,
  isToolWithModelTimeout,
  resolveAgentToolTimeoutMs,
  resolveEffectiveToolTimeoutMs,
  resolveShellTimeoutPolicy,
  timeoutRemediationHint,
} from '@openliri/infra/config/shellTimeoutPolicy';
import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel';
import type { ToolCall, ToolResult } from '@modules/session/types/tool.js';
import { TOOL_ERROR_CODES } from '@openliri/infra/utils/toolContract/toolErrorCodes';

const logger = getLogger('chat:toolTimeout');

/** 超时前可回传的**部分进度**（不是最终结果，必须显式标注“可能不完整”） */
export interface TimeoutPartialProgress {
  /** 模型/用户可读的部分进度文本 */
  output: string;
  /** 已采集到的进度事件数 */
  eventCount: number;
}

/**
 * 2026-12-06（R2-5）：把 Agent 工具的进度事件压缩成**可回传的部分结果**。
 *
 * 背景：真机 `session_mxaxhbevc6e723c708` 的 `agent` 工具 300s 超时只返回
 * `result:null, error:'工具执行超时'`，模型拿不到"子代理已经做到哪一步"，
 * 只能整段重来。进度事件（工具调用/轮次）是超时瞬间唯一可用的信号。
 *
 * 无可用进度 ⇒ 返回 `null`（不编造部分结果，CS04）。
 */
export function buildAgentProgressPartial(
  events: ReadonlyArray<{ data?: Record<string, unknown> }>
): TimeoutPartialProgress | null {
  const lines: string[] = [];
  for (const event of events) {
    const data = event.data ?? {};
    const agentName =
      typeof data.agentName === 'string' && data.agentName
        ? data.agentName
        : 'agent';
    const message =
      typeof data.message === 'string' && data.message
        ? data.message
        : typeof data.action === 'string'
          ? data.action
          : '';
    if (message) lines.push(`- [${agentName}] ${message}`);
  }
  if (lines.length === 0) return null;
  return {
    output: ['【超时前的部分进度（非最终结果，可能不完整）】', ...lines].join(
      '\n'
    ),
    eventCount: lines.length,
  };
}

/**
 * 带超时保护的工具执行包装器。
 *
 * @param executor - 工具执行函数
 * @param toolCall - 工具调用信息
 * @param timeoutMs - 超时毫秒数（默认 300_000 = 5 分钟）
 * @param getPartial - 超时瞬间读取“已获得的部分进度”（Agent 等长工具；返回 null ⇒ 不编造）
 */
export async function withToolTimeout(
  executor: (signal?: AbortSignal) => Promise<ToolResult>,
  toolCall: ToolCall,
  timeoutMs?: number,
  getPartial?: () => TimeoutPartialProgress | null
): Promise<ToolResult> {
  const isAgentTool = toolCall.name === 'agent';
  const policyCap = resolveShellTimeoutPolicy().maxTimeoutMs;
  const envTimeout =
    parseInt(configManager.env('TOOL_EXEC_TIMEOUT_MS') || '', 10) || 0;
  // #2935：agent 工具使用独立超时预算（默认 600s，与 SubAgentEngine 对齐），
  // 不受 shell/code_run 的 300s 策略上限截断；其余工具仍受宿主硬上限约束。
  const timeoutCap = isAgentTool
    ? ABSOLUTE_SHELL_TIMEOUT_CAP_MS
    : policyCap;
  const effectiveTimeout = Math.min(
    timeoutMs ??
      (isAgentTool
        ? (resolveEffectiveToolTimeoutMs('agent', toolCall.arguments) ??
          resolveAgentToolTimeoutMs())
        : envTimeout || policyCap),
    timeoutCap
  );
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('chat:toolTimeout', {
    'tool.name': toolCall.name,
    'tool.timeoutMs': effectiveTimeout,
  });
  const startedAt = Date.now();
  const abortController = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    executor(abortController.signal),
    new Promise<ToolResult>((resolve) => {
      timer = setTimeout(() => {
        // issue #2649：统一单层超时取消语义 —— 先中止底层执行，再返回超时结果，
        // 不再记录与 ToolRegistry 矛盾的“幽灵执行风险”告警。
        try {
          abortController.abort(new Error('tool execution timeout'));
        } catch {
          /* abort listener 异常不影响超时结果 */
        }
        const argHash = crypto
          .createHash('sha256')
          .update(JSON.stringify(toolCall.arguments || {}))
          .digest('hex')
          .slice(0, 16);
        const elapsedMs = Date.now() - startedAt;
        // P1-a（2026-09-02，对标 hermes deadline watchdog）：超时时记录调用栈片段
        // 与运行态快照——定位"工具卡死点"（Node 无法 dump 全线程栈，用当前调用栈 +
        // 内存/CPU 佐证）。此前仅记录工具名+超时值，卡死定位靠猜。
        const callStack = new Error().stack?.split('\n').slice(1, 6).join('\n');
        logger.warn('工具执行超时，已取消底层执行', {
          toolName: toolCall.name,
          timeoutMs: effectiveTimeout,
          elapsedMs,
          argHash,
          callStack,
          heapUsedMB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
        });
        // 风险 2：超时结果标记 retryable: false，防止 LLM 重试导致副作用翻倍
        // 2026-12-06（R2-5）：Agent 长工具超时时回传**已获得的部分进度**（显式标注非最终结果）
        const partial = getPartial?.() ?? null;
        // P0-3（#1818）：shell/code_run 超时附可行动替代建议（显式调大 timeout / 后台任务工具，避免短 sleep 轮询）
        const remediation = isToolWithModelTimeout(toolCall.name)
          ? `；${timeoutRemediationHint()}`
          : '';
        // #2935：外层包装器超时与引擎自身超时在错误文案/元数据上双口径可区分
        const layerTag = isAgentTool
          ? '（timeoutSource=agent_tool_wrapper）'
          : '';
        resolve({
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          result: partial?.output ?? null,
          error: partial
            ? `工具执行超时（${effectiveTimeout}ms）；已返回超时前的部分进度` +
              `（${partial.eventCount} 条，非最终结果）${layerTag}${remediation}`
            : `工具执行超时（${effectiveTimeout}ms）${layerTag}${remediation}`,
          // 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：超时结果此前缺 `failureKind`
          // ⇒ 事件层 `isError=true` 但归因空（INV-EC-O2），熔断分型也无法区分执行失败。
          failureKind: 'tool_error',
          metadata: {
            retryable: false,
            errorCode: TOOL_ERROR_CODES.TIMEOUT,
            // #2935：明确超时层级，区分工具包装器超时与子代理引擎自身超时
            timeoutSource: isAgentTool ? 'agent_tool_wrapper' : 'tool_wrapper',
            timeoutLayer: 'tool_wrapper',
            argHash,
            elapsedMs,
            ...(partial
              ? { partial: true, partialEventCount: partial.eventCount }
              : {}),
          },
        });
      }, effectiveTimeout);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
    try {
      otel.endSpanSafe(span);
    } catch {
      /* span 可能已结束 */
    }
  });
}
