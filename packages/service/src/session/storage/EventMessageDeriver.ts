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
 * EventMessageDeriver — 后端统一派生器（事件溯源单一化 Phase 2 P2-1）
 *
 * 从 events（带 messageId，v1）聚合消息为基线，再按投影（messages.jsonl 的
 * lastEventSeq 版本戳）做覆盖——对应方案 §5.1「events 聚合为基线 + 投影做版本覆盖」。
 *
 * 目标结构：与 CoreAPIImpl.getSessionMessages 现有返回兼容
 *   { id, role, content, timestamp, startedAt, finishReason, tool_calls, toolCallId, blocks, metadata }
 * 使前端 loadConversation 可消费后端派生结果（评审 G7），前后端数出同源。
 */

import type {
  LiriEvent,
  LiriEventType,
} from '@modules/session/types/events.js';
import { getLogger } from '@openliri/infra/monitoring';
import { pickMoreCompleteContent } from '@openliri/infra/utils/common';
import { KNOWN_SESSION_EVENT_TYPES } from '@modules/session/types/knownEventTypes.js';
// 状态块 statusType 契约（CS02）：判据的单一事实来源，与前端共用同一集合
import { isTransientStatusType } from '@shared/types';
import { parseWorkflowStepIterations } from '@modules/session/storage/workflowIterations';

const logger = getLogger('session:event-deriver');

/** 与 getSessionMessages 返回兼容的派生消息 */
export interface DerivedMessage {
  id: string;
  role: string;
  content: string;
  timestamp: number;
  startedAt?: number;
  finishReason?: string;
  /** 主循环终止判定（`turn/end.terminationReason`，2026-11-03 回放可见化） */
  terminationReason?: string;
  tool_calls?: Array<Record<string, unknown>>;
  toolCallId?: string;
  blocks?: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  lastEventSeq?: number;
  /**
   * 2026-11-18（H1，`message-order-key-firstseq.md`）：**首事件 seq** = 排序键。
   *
   * 与 `lastEventSeq`（最后内容事件 seq，版本/墓碑专用）分离：任何"回合结束后才落盘、
   * 且带同一 `messageId` 的事件"都会把 `lastEventSeq` 抬高，若用它排序会让消息
   * 排到自己回复之后（真机 `c2c_9FF0…` 通道会话 8 轮全翻转）。
   */
  firstEventSeq?: number;
}

/** 事件聚合中间态 */
interface Aggregated {
  messageId: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  firstSeq: number;
  maxChunkSeq: number;
  /** 消息所属 turn 号（2026-08-24：派生消息补 finishReason 用） */
  turnNo: number;
  blocks: Array<Record<string, unknown>>;
  tool_calls: Array<Record<string, unknown>>;
}

function makeBlock(
  seq: number,
  type: string,
  data: Record<string, unknown>
): Record<string, unknown> {
  const block: Record<string, unknown> = {
    id: `blk_${seq}`,
    type,
    content: (data.content as string) ?? '',
    ...(data.toolCallId ? { toolCallId: data.toolCallId as string } : {}),
    ...(data.name ? { toolName: data.name as string } : {}),
    ...(data.args !== undefined ? { args: data.args } : {}),
  };
  // D-REPAIR（2026-08-24）：事件派生 tool_call 块补全 toolCall 对象（与投影块结构对齐）。
  // 此前仅存 toolName/args，前端 ToolInlineTags/ToolCallGroup 读 block.toolCall.name
  // 显示工具名 → 事件聚合路径（投影滞后 / fork 子会话等）下工具标签退化为
  // 仅显示状态图标（"✓ ▼"）甚至被过滤（hasMeaningfulContentBlocks 要求 toolCall）。
  if (type === 'tool_call' && (data.toolCallId || data.name)) {
    block.toolCall = {
      id: (data.toolCallId as string) ?? '',
      name: (data.name as string) ?? '',
      arguments: (data.args as Record<string, unknown>) ?? {},
    };
  }
  return block;
}

/**
 * 投影兜底消息的排序键降级（2026-08-24 根因修复）
 *
 * 背景：消息事件缺失（未落盘/损坏行被跳过/存量旧数据）时，消息只能靠 legacy
 * 投影兜底。若投影无 lastEventSeq，此前硬编码 0 排最前，导致"新消息显示在
 * 会话最顶部"（实际时间戳晚于绝大多数消息）。
 *
 * 降级策略：lastEventSeq 缺失时，若消息带有效 timestamp，则按 timestamp 在
 * 事件流时间轴中二分定位"最后一个 time <= ts 的事件 seq"作为近似排序键，
 * 使消息归位到其真实发生时刻附近；无有效时间戳时回退 0。
 *
 * 近似性说明：事件按 seq 升序读入、time 近似升序；异常时间戳导致定位偏差时，
 * 排序函数（主键 lastEventSeq，次键 timestamp，三级 id）仍能稳定兜底。
 */
function resolveFallbackSeq(proj: DerivedMessage, events: LiriEvent[]): number {
  if (typeof proj.lastEventSeq === 'number') return proj.lastEventSeq;
  const ts = typeof proj.timestamp === 'number' ? proj.timestamp : 0;
  if (events.length === 0 || ts <= 0) return 0;
  let lo = 0;
  let hi = events.length - 1;
  let anchor = events[0].seq;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].time <= ts) {
      anchor = events[mid].seq;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return anchor;
}

/**
 * FIX(2026-08-23)：合并相邻 text/thinking block（读时归一化）
 *
 * 历史投影/事件可能按流式 chunk 碎片化为每 token 一个 block（实测一条 7091 字符
 * 消息 → 12031 blocks），前端渲染巨量块组件导致会话页卡死且正文"每 token 一行"。
 * 对任意 blocks 数组做相邻同类型 text/thinking 合并（对齐前端 deriveConversationBlocks 语义）。
 */
function mergeAdjacentTextBlocks(
  blocks: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  const merged: Array<Record<string, unknown>> = [];
  for (const b of blocks) {
    const last = merged[merged.length - 1];
    if ((b.type === 'text' || b.type === 'thinking') && last?.type === b.type) {
      last.content =
        ((last.content as string) ?? '') + ((b.content as string) ?? '');
    } else {
      merged.push({ ...b });
    }
  }
  return merged;
}

/** 压缩区间条目（A-3，2026-08-23） */
export interface CompactionRange {
  startSeq: number;
  endSeq: number;
  summary?: string;
  summaryMessageId?: string;
}

// ─── C-2 富块事件（2026-08-23，对齐前端 deriveConversationBlocks） ─────────

/** 富块事件类型（无 messageId，按事件流归属最近 assistant 消息） */
const RICH_BLOCK_TYPES = new Set<LiriEventType>([
  'assistant/status',
  'assistant/question',
  'assistant/todo',
  'assistant/doc_workflow',
  'assistant/pdca_workflow',
  // P0-1 接入点第二刀 ②b（2026-09-24）：工作流 run 记录（run 级 2 + 成员级 2）
  'assistant/workflow_run_start',
  'assistant/workflow_step_start',
  'assistant/workflow_step_end',
  'assistant/workflow_run_end',
  'assistant/truncation',
  'assistant/deliverable',
  'assistant/diff',
  // CM-5（2026-08-25）：Code Mode 执行块（无 messageId，归属最近 assistant）
  'assistant/code_run',
  // 图片省略决策（log-only 事件的可见提示，归属最近 assistant）
  'context/image-offload',
]);

function isRichBlockEvent(type: LiriEventType): boolean {
  return RICH_BLOCK_TYPES.has(type);
}

/** 富块事件在 blocks 中产出的块类型（用于判断投影是否缺失事件侧的富块） */
const RICH_BLOCK_RENDER_TYPES = new Set([
  'status',
  'question',
  'todo',
  'doc_workflow',
  'pdca_workflow',
  'workflow_run',
  'truncation',
  'deliverable',
  'diff',
  'code_run',
]);

function hasRichBlock(blocks: Array<Record<string, unknown>>): boolean {
  return blocks.some(
    (b) => typeof b.type === 'string' && RICH_BLOCK_RENDER_TYPES.has(b.type)
  );
}

function textBlocksContent(blocks: Array<Record<string, unknown>>): string {
  return blocks
    .filter((b) => b.type === 'text')
    .map((b) => (typeof b.content === 'string' ? b.content : ''))
    .join('');
}

/**
 * 投影覆盖路径选择 blocks：投影正文块可能是流式前导短桩（与
 * `pickMoreCompleteContent` 同源问题），但投影仍携带 status 等富块。
 * - 投影无富块、事件聚合有富块 ⇒ 用事件聚合 blocks；
 * - 投影 blocks 为空 ⇒ 保持既有投影覆盖行为（不把事件 blocks 塞回）；
 * - 事件聚合 text 更完整 ⇒ 用事件 text 替换投影 text，同时保留投影富块。
 */
function selectProjectionBlocks(
  projBlocks: Array<Record<string, unknown>>,
  aggBlocks: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  if (!hasRichBlock(projBlocks) && hasRichBlock(aggBlocks)) return aggBlocks;
  const projText = textBlocksContent(projBlocks);
  const aggText = textBlocksContent(aggBlocks);
  if (aggText.length <= projText.length) return projBlocks;
  if (projBlocks.length === 0) return projBlocks;
  if (!hasRichBlock(projBlocks)) return aggBlocks;
  let inserted = false;
  const merged: Array<Record<string, unknown>> = [];
  for (const block of projBlocks) {
    if (block.type !== 'text') {
      merged.push(block);
      continue;
    }
    if (!inserted) {
      merged.push({ ...block, content: aggText });
      inserted = true;
    }
  }
  if (!inserted) {
    merged.push({
      id: 'blk_projected_text',
      type: 'text',
      content: aggText,
      isStreaming: false,
    });
  }
  return merged;
}

// ─── 工作流 run 聚合卡片（P1-3 §12 D14，2026-10-05）────────────────────────
//
// 4 类事件原地聚合为**一张** `workflow_run` 卡片（替换原先各产一条 `status` 块），
// 与前端 `deriveConversationBlocks` **逐字段同形**（镜像派生，保证回放与实时视图一致）。
// 缺 `run_start` 的 step/run_end 事件**不建卡**（如实丢弃，不编造 —— CS06）。

function findWorkflowBlockIndex(
  blocks: Array<Record<string, unknown>>,
  runId: string
): number {
  return blocks.findIndex(
    (b) =>
      b.type === 'workflow_run' &&
      (b.workflowData as { runId?: unknown } | undefined)?.runId === runId
  );
}

function workflowDataOf(
  block: Record<string, unknown>
): Record<string, unknown> | undefined {
  const d = block.workflowData;
  return typeof d === 'object' && d !== null
    ? (d as Record<string, unknown>)
    : undefined;
}

function asStepRecords(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter(
        (s): s is Record<string, unknown> => typeof s === 'object' && s !== null
      )
    : [];
}

function readStr(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 步骤结果归一：仅接受账本封闭联合（未知值 ⇒ undefined，不猜测 —— CS06） */
function toWorkflowStepOutcome(
  value: unknown
): 'completed' | 'failed' | 'cancelled' | 'skipped' | undefined {
  return value === 'completed' ||
    value === 'failed' ||
    value === 'cancelled' ||
    value === 'skipped'
    ? value
    : undefined;
}

/** 停止原因归一（与 `workflowRunProjection.toStopReason` 同口径） */
function toWorkflowStopReason(
  value: unknown
): 'completed' | 'cancelled' | 'error' | undefined {
  return value === 'completed' || value === 'cancelled' || value === 'error'
    ? value
    : undefined;
}

/** 上游根因候选摘要（P0-2）；无候选或形状不符时不给该片段 */
function rootCauseSummary(value: unknown): string {
  if (!Array.isArray(value)) return '';
  const nodeIds = value
    .map((item) =>
      typeof item === 'object' && item !== null
        ? (item as { nodeId?: unknown }).nodeId
        : undefined
    )
    .filter((nodeId): nodeId is string => typeof nodeId === 'string');
  return nodeIds.length > 0 ? `上游可疑：${nodeIds.join(' → ')}` : '';
}

// ─── D15/D16 工作流中断语义合成（P1-3 §12，2026-10-05，与 D8 工具中断同型） ───
//
// **只在后端重放期做**（D15：前端实时视图中 run 尚在运行，"运行中"才是准确语义，
// 前端合成会把正在跑的 run 误判为中断）。半写残留（缺 `run_end` / 缺 `step_end`）⇒
// run 与**仍在运行中**的步骤标 `interrupted` + 语义化指导文案；计划内未开始的步骤
// 保持 `pending`（如实，不夸大为中断）。**不做续跑恢复**（D16：步骤是带副作用的工具
// 调用，重放会重复副作用）。
const WORKFLOW_INTERRUPTED_HINT =
  '工作流执行中断，运行结果未知。若含对外副作用（如已发出邮件 / 已写入文件），请先确认外部状态，再决定是否重试。';

function markOrphanWorkflowBlocks(
  blocks: Array<Record<string, unknown>>,
  preserveRunning = false
): Array<Record<string, unknown>> {
  return blocks.map((b) => {
    if (b.type !== 'workflow_run') return b;
    const data = workflowDataOf(b);
    if (!data || data.status !== 'running') return b;
    // issue #1950：会话/run 仍活跃时保持 running，不误合成 interrupted
    if (preserveRunning) return b;
    const steps = asStepRecords(data.steps).map((s) =>
      s.status === 'running' ? { ...s, status: 'interrupted' } : s
    );
    return {
      ...b,
      workflowData: {
        ...data,
        status: 'interrupted',
        steps,
        interruptedHint: WORKFLOW_INTERRUPTED_HINT,
      },
    };
  });
}

// ─── D8 工具中断语义合成（2026-08-24，对齐 deepseek-harness repair.ts） ─────

/** 工具中断语义文案：已记录但无结果（崩溃/中断后结果未知） */
const TOOL_OUTCOME_UNKNOWN =
  '工具调用已发起但未记录结果，其结果未知。若需重试，请先确认工具执行是只读/幂等操作；若可能有副作用，请先验证外部状态或询问用户，不要盲目重试。';

/** 工具中断语义文案：未记录开始执行 */
const TOOL_NOT_STARTED = '工具调用在记录执行前被中断，如需仍可重试。';

/**
 * C-2：内部过渡状态过滤。
 *
 * **判据收敛（CS02）**：原为"前端实现的镜像拷贝"（双端各一份、逐字重复，含 13 条字符串模式回退），
 * 现改为**引用共享契约** `isTransientStatusType`（与前端 `chat-toolcall.slice.ts` 同一集合）
 * —— 判据单一事实来源，双端取值口径不可能再漂移；字符串回退已删除。
 * 详见 `.trae/specs/chat-status-type-contract.md`。
 */
function isInternalTransitionStatus(
  content: string,
  statusType?: string
): boolean {
  // content 形参保留（调用方签名不变）；判据只用 statusType
  void content;
  return isTransientStatusType(statusType);
}

/**
 * C-2：把富块事件转换为 block 追加到目标消息的 blocks（对齐前端聚合器）：
 * - status：过滤 compaction（context/compaction 分支处理）+ 内部过渡态 + 连续重复去重
 * - question / doc_workflow：直接 push
 * - todo：write 全量新建 + update 增量合并（对齐前端 write/update 规则）
 * - truncation：text 块 + content 累加
 */
function applyRichBlock(ev: LiriEvent, agg: Aggregated): void {
  const blocks = agg.blocks;
  const data = ev.data as Record<string, unknown>;
  switch (ev.type) {
    case 'context/image-offload': {
      const omitted = Array.isArray(data.omitted) ? data.omitted.length : 0;
      if (omitted <= 0) break;
      const attached =
        typeof data.attached === 'number' && Number.isFinite(data.attached)
          ? Math.max(0, Math.floor(data.attached))
          : 0;
      const model =
        typeof data.resolvedModel === 'string' && data.resolvedModel
          ? data.resolvedModel
          : typeof data.protocol === 'string' && data.protocol
            ? data.protocol
            : undefined;
      blocks.push({
        id: `blk_${ev.seq}`,
        type: 'status',
        content: '',
        status: 'image_offload',
        imageOffloadData: {
          attached,
          omitted,
          ...(model ? { model } : {}),
        },
      });
      break;
    }
    case 'assistant/status': {
      const content = (data.content as string) ?? '';
      const statusType = data.statusType as string | undefined;
      const phase = data.phase as 'compacting' | 'done' | undefined;
      // compaction 已由 context/compaction 分支处理，这里避免重复
      if (statusType === 'compaction') break;
      // 内部过渡状态 → 丢弃（与前端 isInternalTransitionStatus 一致）
      if (isInternalTransitionStatus(content, statusType)) break;
      // 连续重复 status 去重（对齐前端 addStatus：连续相同 content 跳过）
      const last = blocks[blocks.length - 1];
      if (last?.type === 'status' && last.content === content) break;
      blocks.push({
        id: `blk_${ev.seq}`,
        type: 'status',
        content,
        ...(statusType ? { status: statusType } : {}),
        ...(phase ? { phase } : {}),
        ...(data.toolCallId ? { toolCallId: data.toolCallId as string } : {}),
        ...(data.watermark ? { watermark: data.watermark } : {}),
      });
      break;
    }
    case 'assistant/question': {
      blocks.push({
        id: `blk_${ev.seq}`,
        type: 'question',
        content: (data.question as string) ?? '',
        questionData: {
          questionId: data.questionId,
          question: data.question,
          header: data.header,
          options: data.options,
          ...(data.multiSelect !== undefined
            ? { multiSelect: data.multiSelect }
            : {}),
        },
      });
      break;
    }
    case 'assistant/todo': {
      const action = data.action as 'write' | undefined;
      if (action === 'write' && data.taskCard) {
        const card = data.taskCard as Record<string, unknown>;
        const cardTitle = (card.title as string) ?? '';
        const newBlock = {
          id: `blk_${ev.seq}`,
          type: 'todo',
          content: cardTitle,
          taskCard: card,
        };
        // 任务分解重复修复（2026-08-26）：生产落盘事件 action 恒为 'write'
        // （streamMessageFlow 硬编码），连续 write 按 title 查重——命中已有
        // todo 块则全量替换（回放不重复建卡，对齐前端 deriveConversationBlocks）
        const existingIdx = blocks.findIndex(
          (b) => b.type === 'todo' && b.content === cardTitle
        );
        if (existingIdx !== -1) {
          blocks[existingIdx] = newBlock;
        } else {
          blocks.push(newBlock);
        }
      }
      break;
    }
    case 'assistant/doc_workflow': {
      blocks.push({
        id: `blk_${ev.seq}`,
        type: 'doc_workflow',
        content: (data.title as string) ?? '',
        docWorkflowData: data,
      });
      break;
    }
    case 'assistant/pdca_workflow': {
      blocks.push({
        id: `blk_${ev.seq}`,
        type: 'pdca_workflow',
        content: (data.message as string) ?? '',
        pdcaWorkflowData: data,
      });
      break;
    }
    // ─── 工作流 run 记录（P1-3 §12 D14 聚合卡片，2026-10-05）────────────────
    // 4 类事件原地聚合为一张 `workflow_run` 卡片（与前端 deriveConversationBlocks 同形）。
    // step/run_end 在缺 run_start 时不建卡（如实丢弃，不编造 —— CS06）。
    case 'assistant/workflow_run_start': {
      const runId = readStr(data.runId);
      const workflow = readStr(data.workflow);
      // issue #2496：缺关键字段的畸形事件 fail-closed，不建幽灵卡片
      if (!runId || !workflow || typeof data.startedAt !== 'number') break;
      const planned = Array.isArray(data.steps)
        ? data.steps.filter((s): s is string => typeof s === 'string')
        : [];
      const block: Record<string, unknown> = {
        id: `blk_${ev.seq}`,
        type: 'workflow_run',
        content: workflow,
        workflowData: {
          runId,
          workflow,
          status: 'running',
          steps: planned.map((stepId) => ({
            stepId,
            tool: stepId,
            description: '',
            status: 'pending',
          })),
        },
      };
      const idx = findWorkflowBlockIndex(blocks, runId);
      if (idx !== -1) blocks[idx] = block;
      else blocks.push(block);
      break;
    }
    case 'assistant/workflow_step_start': {
      const idx = findWorkflowBlockIndex(blocks, readStr(data.runId));
      const prev = idx !== -1 ? workflowDataOf(blocks[idx]) : undefined;
      if (!prev) break; // 未见 run_start ⇒ 不建卡（CS06）
      const stepId = readStr(data.stepId);
      if (!stepId) break;
      const toolRaw = readStr(data.tool);
      const description = readStr(data.description);
      const steps = asStepRecords(prev.steps);
      const found = steps.some((s) => s.stepId === stepId);
      const nextSteps = found
        ? steps.map((s) =>
            s.stepId === stepId
              ? {
                  ...s,
                  ...(toolRaw ? { tool: toolRaw } : {}),
                  ...(description ? { description } : {}),
                  status: 'running',
                }
              : s
          )
        : [
            ...steps,
            {
              stepId,
              tool: toolRaw || stepId,
              description,
              status: 'running',
            },
          ];
      blocks[idx] = {
        ...blocks[idx],
        workflowData: { ...prev, steps: nextSteps },
      };
      break;
    }
    case 'assistant/workflow_step_end': {
      const idx = findWorkflowBlockIndex(blocks, readStr(data.runId));
      const prev = idx !== -1 ? workflowDataOf(blocks[idx]) : undefined;
      if (!prev) break; // 未见 run_start ⇒ 不建卡（CS06）
      const stepId = readStr(data.stepId);
      if (!stepId) break;
      const toolRaw = readStr(data.tool);
      const description = readStr(data.description);
      const outcome = toWorkflowStepOutcome(data.outcome);
      // issue #2580：缺失/空 description/tool 不得覆盖已有步骤描述或工具
      const patch: Record<string, unknown> = {};
      if (toolRaw) patch.tool = toolRaw;
      if (description) patch.description = description;
      if (outcome) patch.status = outcome;
      if (typeof data.durationMs === 'number')
        patch.durationMs = data.durationMs;
      if (data.synthesized === true) patch.synthesized = true;
      if (typeof data.attempts === 'number') patch.attempts = data.attempts;
      const stepError = readStr(data.error);
      if (stepError) patch.error = stepError;
      const stepIterations = parseWorkflowStepIterations(data.iterations);
      if (stepIterations.length > 0) patch.iterations = stepIterations;
      const steps = asStepRecords(prev.steps);
      const found = steps.some((s) => s.stepId === stepId);
      const nextSteps = found
        ? steps.map((s) => (s.stepId === stepId ? { ...s, ...patch } : s))
        : [
            ...steps,
            {
              stepId,
              tool: toolRaw || stepId,
              description,
              status: outcome ?? 'running',
              ...patch,
            },
          ];
      blocks[idx] = {
        ...blocks[idx],
        workflowData: { ...prev, steps: nextSteps },
      };
      break;
    }
    case 'assistant/workflow_run_end': {
      const runId = readStr(data.runId);
      if (!runId) break;
      const idx = findWorkflowBlockIndex(blocks, runId);
      const prev = idx !== -1 ? workflowDataOf(blocks[idx]) : undefined;
      if (!prev) break; // 未见 run_start ⇒ 不建卡（CS06）
      const stopReason = toWorkflowStopReason(data.stopReason);
      const nextData: Record<string, unknown> = {
        ...prev,
        status:
          stopReason === 'completed'
            ? 'completed'
            : stopReason === 'cancelled'
              ? 'cancelled'
              : 'failed',
      };
      if (stopReason) nextData.stopReason = stopReason;
      if (typeof data.durationMs === 'number') {
        nextData.durationMs = data.durationMs;
      }
      const failedStep = readStr(data.failedStep);
      if (failedStep) nextData.failedStep = failedStep;
      const err = readStr(data.error);
      if (err) nextData.error = err;
      const summary = rootCauseSummary(data.rootCauseCandidates);
      if (summary) nextData.rootCauseSummary = summary;
      blocks[idx] = { ...blocks[idx], workflowData: nextData };
      break;
    }
    case 'assistant/truncation': {
      const suffix = (data.suffix as string) ?? '';
      blocks.push({
        id: `blk_${ev.seq}`,
        type: 'text',
        content: suffix,
      });
      agg.content = (agg.content ?? '') + suffix;
      break;
    }
    case 'assistant/deliverable': {
      blocks.push({
        id: `blk_${ev.seq}`,
        type: 'deliverable',
        content: (data.summary as string) ?? '',
        deliverableData: data,
      });
      break;
    }
    case 'assistant/diff': {
      blocks.push({
        id: `blk_${ev.seq}`,
        type: 'diff',
        content: (data.diff as string) ?? '',
        diffData: data,
      });
      break;
    }
    // CM-5（2026-08-25）：Code Mode 执行块（对齐前端 deriveConversationBlocks code_run 分支）
    case 'assistant/code_run': {
      blocks.push({
        id: `blk_${ev.seq}`,
        type: 'code_run',
        content: (data.code as string) ?? 'Code Run',
        codeRunData: data,
      });
      break;
    }
    default:
      break;
  }
}

/**
 * A-3（2026-08-23）：压缩区间合并（连续覆盖，评审 v0.4#2）。
 * 最新（靠后）区间优先，summary/summaryMessageId 取后到区间。
 *
 * 归一化（CS01）：写路径 streamMessageFlow 与读路径本文件共用此实现，
 * 禁止两处重复维护合并逻辑。
 */
export function mergeCompactionRanges(
  ranges: CompactionRange[]
): CompactionRange[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a.startSeq - b.startSeq);
  const merged: CompactionRange[] = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.startSeq <= last.endSeq + 1) {
      last.endSeq = Math.max(last.endSeq, r.endSeq);
      if (r.summary !== undefined) last.summary = r.summary;
      if (r.summaryMessageId !== undefined)
        last.summaryMessageId = r.summaryMessageId;
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

/**
 * D4（2026-09-23）：从事件流提取压缩区间（`context/compaction` 事件的 `compactedRange`）。
 *
 * 这是压缩区间的**唯一权威来源**——`session.metadata.trajectoryCompactions`
 * 降级为可重建缓存（见 `resolveCompactionRanges`）。
 */
export function extractCompactionRangesFromEvents(
  events: LiriEvent[]
): CompactionRange[] {
  const ranges: CompactionRange[] = [];
  for (const ev of events) {
    if (ev.type !== 'context/compaction') continue;
    const d = ev.data as {
      compactedRange?: { startSeq?: number; endSeq?: number };
      summary?: string;
      summaryMessageId?: string;
    };
    if (
      d.compactedRange &&
      typeof d.compactedRange.startSeq === 'number' &&
      typeof d.compactedRange.endSeq === 'number'
    ) {
      ranges.push({
        startSeq: d.compactedRange.startSeq,
        endSeq: d.compactedRange.endSeq,
        summary: d.summary,
        summaryMessageId: d.summaryMessageId,
      });
    }
  }
  return ranges;
}

/**
 * D4（2026-09-23）：缓存 + 事件两源解析压缩区间 —— **事件为唯一权威**。
 *
 * 语义（Spec 裁决 D4）：
 * - 缓存优先命中：缓存独有区间（事件侧无同起点区间）原样保留（历史会话兼容）；
 * - **冲突 ⇒ 事件胜 + warning**：同 `startSeq` 但 `endSeq`/`summary`/`summaryMessageId`
 *   不一致时以事件为准，并记 warning（`session:event-deriver`）；
 * - 事件独有区间一律采用（缓存缺失/被删时仍可**仅凭事件重建**）。
 *
 * @param cached `session.metadata.trajectoryCompactions`（可重建缓存）
 * @param fromEvents `extractCompactionRangesFromEvents` 的结果（权威）
 */
export function resolveCompactionRanges(
  cached: CompactionRange[],
  fromEvents: CompactionRange[]
): CompactionRange[] {
  if (fromEvents.length === 0) return cached;
  // 缓存写入前已经过 mergeCompactionRanges 合并；事件侧必须先按同一规则归一，
  // 否则合法相邻/重叠事件会与合并后的缓存区间误判冲突。
  const authoritativeRanges = mergeCompactionRanges(fromEvents);
  const byStart = new Map<number, CompactionRange>();
  for (const r of authoritativeRanges) byStart.set(r.startSeq, r);

  const resolved: CompactionRange[] = [];
  const claimed = new Set<number>();
  for (const c of cached) {
    const authoritative = byStart.get(c.startSeq);
    if (!authoritative) {
      resolved.push(c);
      continue;
    }
    if (!sameCompactionRange(c, authoritative)) {
      logger.warn('session:event-deriver 压缩区间缓存与事件冲突，以事件为准', {
        cached: {
          startSeq: c.startSeq,
          endSeq: c.endSeq,
          summaryMessageId: c.summaryMessageId,
        },
        event: {
          startSeq: authoritative.startSeq,
          endSeq: authoritative.endSeq,
          summaryMessageId: authoritative.summaryMessageId,
        },
      });
    }
    resolved.push(authoritative);
    claimed.add(c.startSeq);
  }
  for (const e of authoritativeRanges) {
    if (!claimed.has(e.startSeq)) resolved.push(e);
  }
  return mergeCompactionRanges(resolved);
}

/** 两区间在权威字段上是否等价（冲突判定用；缓存未持久化的可选字段不参与误报） */
function sameCompactionRange(a: CompactionRange, b: CompactionRange): boolean {
  if (a.endSeq !== b.endSeq) return false;
  if (
    a.summaryMessageId !== undefined &&
    a.summaryMessageId !== b.summaryMessageId
  ) {
    return false;
  }
  if (a.summary !== undefined && a.summary !== b.summary) return false;
  return true;
}

/** 收集工具调用终态（tool/result | tool/canceled）；返回该事件是否已被消费 */
function collectTerminalToolCall(
  ev: LiriEvent,
  terminalToolCallIds: Set<string>
): boolean {
  if (ev.type !== 'tool/result' && ev.type !== 'tool/canceled') return false;
  const d = ev.data as { toolCallId?: string };
  if (d.toolCallId) terminalToolCallIds.add(d.toolCallId);
  return true;
}

/**
 * 从事件流聚合 + 投影覆盖派生消息。
 *
 * @param events 全量事件（v1 事件带 messageId）
 * @param projections 投影消息（messages.jsonl，含 lastEventSeq）
 * @param opts.compactionRanges 会话 metadata.trajectoryCompactions（**可重建缓存**：
 *   命中优先；与 `context/compaction` 事件冲突时**事件为准** + warning，见
 *   `resolveCompactionRanges`）
 * @returns 派生消息（按首事件 seq 升序；纯投影消息按 lastEventSeq 插入；压缩 summary 按区间 endSeq 插入）
 */
export function deriveMessagesFromEvents(
  events: LiriEvent[],
  projections: DerivedMessage[],
  opts?: {
    compactionRanges?: CompactionRange[];
    /** issue #1950：会话/工作流仍活跃时保留 running 状态 */
    sessionStreaming?: boolean;
    preserveRunningWorkflows?: boolean;
  }
): DerivedMessage[] {
  const preserveActiveWorkflows =
    opts?.sessionStreaming === true || opts?.preserveRunningWorkflows === true;
  // D4：事件为唯一权威；metadata 仅作缓存（冲突 ⇒ 事件胜 + warning；缓存缺失 ⇒ 事件重建）
  const ranges = resolveCompactionRanges(
    opts?.compactionRanges ?? [],
    extractCompactionRangesFromEvents(events)
  );
  const isCompactedSeq = (seq: number): boolean =>
    ranges.some((r) => seq >= r.startSeq && seq <= r.endSeq);
  /**
   * 2026-12-03：投影侧也要遵守压缩区间 —— 否则
   * ① 压缩区间内的历史消息经"纯投影兜底"重新出现；
   * ② 压缩摘要（persisted 到投影）与区间合成的 summary 同 id 重复出现。
   */
  const compactionSummaryIds = new Set(
    ranges
      // 仅"事件带非空摘要"的区间才会合成 summary ⇒ 这类 id 才需要跳过投影（避免重复）；
      // 空摘要（Tier2）不得跳过投影，否则会丢掉投影侧的真实内容。
      .filter((r) => typeof r.summary === 'string' && r.summary.length > 0)
      .map((r) => r.summaryMessageId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  );
  const isCompactedProjection = (m: DerivedMessage): boolean =>
    compactionSummaryIds.has(m.id) ||
    (typeof m.lastEventSeq === 'number' && isCompactedSeq(m.lastEventSeq));

  const aggregated = new Map<string, Aggregated>();

  // ① 事件流聚合为基线（先读全 events，评审 A1'）
  // C-2：跟踪最近 assistant 消息 id——富块事件（无 messageId）按事件流归属
  //（对齐前端聚合器 state.current 语义）
  let lastAssistantMid: string | undefined;
  // D8（2026-08-24）：已进入终态的工具调用 id 集合（tool/result 或 tool/canceled），
  // 用于检测"孤儿 tool_call"（已发起但无终态）→ 派生时合成语义文案
  const terminalToolCallIds = new Set<string>();
  // 2026-08-24 中断提示链路（3.5）：跟踪每个 turn 的 finishReason，
  // 供该 turn 内消息派生补 finishReason（中断 turn 的消息在回放时显示中断提示）
  let currentTurnNo = 0;
  const finishReasonByTurn = new Map<number, string>();
  // 2026-11-03 P1 回放补齐：终止判定（`turn/end.terminationReason`）同样按 turn 记录——
  // 实时流走 `metadata.terminationReason` 能看到徽标，历史回放此前丢失该字段
  // ⇒ 打开会话后徽标消失（真机实证：circuit_breaker 只以正文原始字符串出现）。
  const terminationReasonByTurn = new Map<number, string>();
  // P1-3（2026-11-04）：该 turn 的结束原因是**崩溃恢复合成**的 closer 提供的
  //（`turn/end.synthetic === true`）⇒ 派生时不再当作"用户可见的中断"。
  // 与下面的"有正文 ⇒ 不补 canceled"启发式并存，但以结构化标记为准。
  const syntheticFinishTurns = new Set<number>();
  for (const ev of events) {
    // A-3：跳过被压缩区间内的事件（旧消息不回放）
    if (isCompactedSeq(ev.seq)) continue;
    // D8：终态工具收集——无论事件是否参与消息聚合（tool/result 不单独成消息）
    if (collectTerminalToolCall(ev, terminalToolCallIds)) continue;
    // D2（2026-08-24）：未知事件类型告警——正常读取路径已由 EventLogStorage.read
    // 过滤（assertEventReadable），此处防御直调 deriveMessagesFromEvents 的场景
    if (!KNOWN_SESSION_EVENT_TYPES.has(ev.type) && ev.ignorable !== true) {
      logger.warn('event-deriver: 遇到未知事件类型', {
        eventSeq: ev.seq,
        eventType: ev.type,
      });
    }
    const data = ev.data as Record<string, unknown>;

    // 2026-08-24 中断提示链路（3.5）：turn 边界跟踪（turn/start 更新当前 turn，
    // turn/end 记录该 turn 的 finishReason，供后续消息派生使用）
    if (ev.type === 'turn/start') {
      currentTurnNo = typeof data.turn === 'number' ? data.turn : currentTurnNo;
      continue;
    }
    if (ev.type === 'turn/end') {
      const fr = data.finishReason;
      // 2026-08-24 根因修复：
      // ① key 用事件自身的 data.turn（而非 currentTurnNo）——turn/end 配对可能
      //    因崩溃恢复合成的 closers 与 turn/start 错位，用 currentTurnNo 会记错 turn
      // ② 非 canceled 优先——崩溃恢复（interruptedTurnClosers）合成的 canceled
      //    turn/end 追加在文件后部，若后写覆盖会把真实 tool_use/stop 抹成 canceled，
      //    导致所有回复在前端显示"该回复已中断"
      const turnNo = typeof data.turn === 'number' ? data.turn : currentTurnNo;
      const synthetic = data.synthetic === true;
      if (typeof fr === 'string' && fr) {
        const existing = finishReasonByTurn.get(turnNo);
        if (synthetic) {
          // P1-3：合成 closer 只做**兜底**（没有真实结束原因时才落），
          // 并登记"该原因来自合成"⇒ 派生时不展示中断提示。
          if (!existing) {
            finishReasonByTurn.set(turnNo, fr);
            syntheticFinishTurns.add(turnNo);
          }
        } else {
          if (!existing || existing === 'canceled' || fr !== 'canceled') {
            finishReasonByTurn.set(turnNo, fr);
          }
          // 真实 closer 到达 ⇒ 不再是"合成原因"
          syntheticFinishTurns.delete(turnNo);
        }
      }
      // 2026-11-03 P1：终止判定随 turn 记录（崩溃恢复合成的 closers 不带该字段，
      // 因此"后写覆盖"不会把真实的非 completed 原因抹成缺失）。
      const tr = data.terminationReason;
      if (typeof tr === 'string' && tr) {
        terminationReasonByTurn.set(turnNo, tr);
      }
      continue;
    }

    /**
     * L5（2026-12-12）：挂起轮**不写** `turn/end`（跨挂起回合）⇒ 回合级终态改由
     * `session/suspension{phase:'suspended', terminationReason}` 提供。
     *
     * 为什么必须消费：刷新/回放走服务端派生（本函数 → `getSessionMessages`），若只认
     * `turn/end`，挂起轮派生消息会丢掉 `awaiting_approval` ⇒ 前端 `isAwaitingApprovalTurn`
     * 失效（助手正文里的「等待审批」提示不再被审批卡替代，刷新后重复一行）。
     * 后写覆盖：真正跑完的 `turn/end` 会把同一 turn 的原因刷新为 `completed`。
     */
    if (ev.type === 'session/suspension') {
      const tr = data.terminationReason;
      if (data.phase === 'suspended' && typeof tr === 'string' && tr) {
        // `turn` 缺省时按当前轮归属（兼容早期写入）
        const turnNo =
          typeof data.turn === 'number' ? data.turn : currentTurnNo;
        terminationReasonByTurn.set(turnNo, tr);
      }
      continue;
    }

    const mid = typeof data.messageId === 'string' ? data.messageId : undefined;

    // C-2：富块事件（无 messageId）→ 归属最近 assistant 消息的 blocks
    if (!mid && isRichBlockEvent(ev.type)) {
      if (lastAssistantMid) {
        const agg = aggregated.get(lastAssistantMid);
        if (agg) applyRichBlock(ev, agg);
      }
      continue;
    }

    if (!mid) continue; // v0 事件（无 messageId）不参与聚合，由投影兜底

    // 2026-11-18（真机 `c2c_9FF0D4BE58D7363BD09464E699C1154A`，QQ 通道会话）：
    // **执行生命周期事件不参与消息聚合与排序**。`execution/*`（prepared / ownership_decision /
    // status_changed）携带的是**入站用户消息 id**，但落盘发生在**回合结束之后** ⇒ 若计入
    // `maxChunkSeq`，该用户消息的排序键会大于自己的助手回复（实测 14 > 9、32 > 26 …，8 轮全翻转）
    // ⇒ Web 会话页出现"答案排在问题之上"的乱序。它们不承载消息内容（聚合分支无对应 case）⇒ 跳过。
    if (ev.type.startsWith('execution/')) continue;

    let agg = aggregated.get(mid);
    if (!agg) {
      agg = {
        messageId: mid,
        role: 'assistant',
        content: '',
        timestamp: ev.time,
        firstSeq: ev.seq,
        maxChunkSeq: ev.seq,
        turnNo: currentTurnNo,
        blocks: [],
        tool_calls: [],
      };
      aggregated.set(mid, agg);
    }
    agg.maxChunkSeq = Math.max(agg.maxChunkSeq, ev.seq);

    if (
      ev.type === 'assistant/text' ||
      // F-2（2026-09-02）：text-batch 为聚合批事件，回放语义与逐条 text 一致
      ev.type === 'assistant/text-batch'
    ) {
      agg.content += (data.content as string) ?? '';
      // FIX(2026-08-23)：text 是流式 delta，合并到最后一个相邻 text block（对齐前端
      // deriveConversationBlocks）。原先每个 chunk 新建 block → 一条消息碎片化为上千 blocks
      //（实测 contentLen=7091 → blockCount=12031），前端渲染巨量块组件导致会话页卡死。
      const lastText = agg.blocks[agg.blocks.length - 1];
      if (lastText?.type === 'text') {
        lastText.content =
          ((lastText.content as string) ?? '') + (data.content ?? '');
      } else {
        agg.blocks.push(makeBlock(ev.seq, 'text', data));
      }
      lastAssistantMid = mid;
    } else if (ev.type === 'assistant/thinking') {
      // FIX(2026-08-23)：thinking 同为流式 delta，合并到最后一个相邻 thinking block
      const lastThink = agg.blocks[agg.blocks.length - 1];
      if (lastThink?.type === 'thinking') {
        lastThink.content =
          ((lastThink.content as string) ?? '') + (data.content ?? '');
      } else {
        agg.blocks.push(makeBlock(ev.seq, 'thinking', data));
      }
      lastAssistantMid = mid;
    } else if (ev.type === 'assistant/tool_call') {
      agg.blocks.push(
        makeBlock(ev.seq, 'tool_call', {
          toolCallId: data.toolCallId as string,
          name: data.name as string,
          args: data.args,
          content: '',
        })
      );
      agg.tool_calls.push({
        id: data.toolCallId,
        type: 'function',
        function: {
          name: data.name,
          arguments: JSON.stringify(data.args ?? {}),
        },
      });
      lastAssistantMid = mid;
    } else if (ev.type === 'user/message') {
      agg.role = 'user';
      agg.content = (data.content as string) ?? '';
      // F4（2026-08-25）：透传 replyToId，刷新后回复引用（被回复标记/引用跳转）不丢失
      if (data.replyToId) {
        (agg as { replyToId?: string }).replyToId = data.replyToId as string;
      }
    }
    // tool/result：结果已含在 assistant 的 tool_call blocks（前端配对），此处不单独成消息
  }

  const result: DerivedMessage[] = [];
  const usedProjectionIds = new Set<string>();

  // D8（2026-08-24）：孤儿 tool_call 块（已发起但无终态）标记中断语义。
  // 仅处理工具块：无 toolCallId 或已进入终态（tool/result/tool/canceled）的保留原样。
  const markOrphanToolBlocks = (
    blocks: Array<Record<string, unknown>>
  ): Array<Record<string, unknown>> =>
    blocks.map((b) => {
      if (b.type !== 'tool_call' || !b.toolCallId) return b;
      if (terminalToolCallIds.has(b.toolCallId as string)) return b;
      return {
        ...b,
        status: 'interrupted',
        // 语义化指导文案（对齐 deepseek-harness repair.ts）——由前端按块渲染展示
        error: TOOL_OUTCOME_UNKNOWN,
      };
    });

  // ② 投影做版本覆盖（以消息为单位，评审 A1）
  for (const agg of aggregated.values()) {
    const proj = projections.find((p) => p.id === agg.messageId);
    // 2026-08-24 中断提示链路（3.5）：该消息所属 turn 若为中断结束
    //（finishReason=canceled/error），派生消息补充该 finishReason，
    // 使回放时中断 turn 内的消息能显示中断提示（不依赖投影是否带 finishReason）
    const turnFinish = finishReasonByTurn.get(agg.turnNo);
    // 2026-08-24 补充修复（代码根治，免清洗/删数据）：崩溃恢复合成的 canceled
    // turn/end 常与"turn 实际已完成但 turn/end 丢失/损坏"混淆（事件溯源早期
    // 工具型轮次 turn/end 未写入 + 半写损坏行，崩溃恢复每次读取都合成 canceled）。
    // 消息有完整正文时视为已完成——不补 canceled，否则打开历史记录时所有正常
    // 回复都显示"该回复已中断"。仅消息无正文（thinking-only / 空）时才视为
    // 真中断并补 canceled（此时没有可展示的正文，提示"生成中断"是准确的）。
    const hasFullContent =
      typeof agg.content === 'string' && agg.content.trim().length > 0;
    // P1-3：合成 closer 带来的原因不是用户可感知的中断 ⇒ 不补 canceled。
    const finishFromSynthetic = syntheticFinishTurns.has(agg.turnNo);
    const interruptedTurnFinish =
      turnFinish === 'error'
        ? 'error'
        : turnFinish === 'canceled' && !finishFromSynthetic && !hasFullContent
          ? 'canceled'
          : undefined;
    // 阶段 A（A1-f，历史回填）：本轮以 `sessions_yield` 让出（turn/end
    // finishReason='yielded'）时，把该语义带到派生消息上——历史回放才能识别
    // "已让出、等待子代理结算"，而不是看起来像一次普通结束。
    // 与 canceled 的"中断提示"不同：yield 不是异常，仅作语义标记。
    const yieldTurnFinish = turnFinish === 'yielded' ? 'yielded' : undefined;
    // 2026-11-03 P1：该消息所属 turn 的终止判定（无则 undefined ⇒ 前端不显示徽标）
    const turnTerminationReason = terminationReasonByTurn.get(agg.turnNo);
    if (
      proj &&
      typeof proj.lastEventSeq === 'number' &&
      proj.lastEventSeq >= agg.maxChunkSeq
    ) {
      // 投影可信 → 用投影覆盖聚合结果（省去 chunk→content 拼接）
      usedProjectionIds.add(proj.id);
      // 2026-12-21：续跑轮（审批后续跑）的助手消息投影常只有 metadata/tool_calls、blocks 为空，
      // 富块事件（assistant/todo 等）只在事件聚合侧；投影缺富块时改用事件聚合 blocks。
      const projBlocks = mergeAdjacentTextBlocks(proj.blocks ?? []);
      const selectedBlocks = selectProjectionBlocks(projBlocks, agg.blocks);
      result.push({
        ...proj,
        role: proj.role ?? agg.role,
        // 2026-09-22 根因修复：原 `proj.content || agg.content` 以"**非空**"为判据 ⇒ 投影的
        // **流式前导短桩**（真机实证：content=120 字符，而同条 `blocks` 正文=2758 字符）
        // 会覆盖事件侧聚合出的完整正文 ⇒ 模型看到的该轮答复近乎空壳，下一轮"不知道自己
        // 写过什么"⇒ **从头重写**（同一开场重复落盘、上下文膨胀、旧框架残留复读）。
        // 改为"**取更完整者**" —— 与 `:670` 排序键"以事件真实序为准"同一原则：
        // 投影只作**补齐**，不作**降级**。
        content: pickMoreCompleteContent(proj.content ?? '', agg.content ?? ''),
        // 2026-08-24 根因修复：排序键以事件真实序（maxChunkSeq）为准，而非投影
        // lastEventSeq——投影版本戳可能错误指向后续事件（如损坏行/并发写入后
        // updateMessageBlocks 落盘的 seq 漂移），导致该消息被排到实际时序之后
        //（"AI 回复被混合进下一轮"）。内容用投影补齐，位置按事件序归位。
        lastEventSeq: agg.maxChunkSeq,
        firstEventSeq: agg.firstSeq,
        // 2026-08-24 中断提示链路（3.5）：投影无 finishReason 时按所属 turn 补充
        // 阶段 A（A1-f）：yield 让出语义同样按 turn 补充
        finishReason:
          proj.finishReason ?? interruptedTurnFinish ?? yieldTurnFinish,
        // 2026-11-03 P1：终止判定按 turn 回填（`completed` 由前端忽略，不显示徽标）
        ...(turnTerminationReason
          ? { terminationReason: turnTerminationReason }
          : {}),
        // FIX(2026-08-23)：读时归一化——投影 blocks 可能按流式 chunk 碎片化
        //（每 token 一个 text block），合并相邻 text/thinking 防前端渲染卡死
        // D15/D16：投影覆盖路径同样做工作流中断合成（重放期，与工具中断同型）
        blocks: markOrphanWorkflowBlocks(
          markOrphanToolBlocks(selectedBlocks),
          preserveActiveWorkflows
        ),
      });
    } else {
      result.push({
        id: agg.messageId,
        role: agg.role,
        content: agg.content,
        timestamp: agg.timestamp,
        // B-2（2026-08-23）：统一排序键——事件聚合消息用最后 chunk seq
        lastEventSeq: agg.maxChunkSeq,
        firstEventSeq: agg.firstSeq,
        // 2026-08-24 中断提示链路（3.5）：中断 turn 的消息补 finishReason
        // 阶段 A（A1-f）：yield 让出语义同样按 turn 补充
        finishReason: interruptedTurnFinish ?? yieldTurnFinish,
        // 2026-11-03 P1：终止判定按 turn 回填（同上）
        ...(turnTerminationReason
          ? { terminationReason: turnTerminationReason }
          : {}),
        blocks: markOrphanWorkflowBlocks(
          markOrphanToolBlocks(agg.blocks),
          preserveActiveWorkflows
        ),
        tool_calls: agg.tool_calls.length > 0 ? agg.tool_calls : undefined,
        // 2026-10-27（BUG-G）：投影"版本戳不够新"时（`proj.lastEventSeq < maxChunkSeq`）
        // 上面分支不成立，原先**整条 metadata 被丢掉** —— 而 metadata 只有投影侧有
        //（事件流无对应载体：`workspacePath` / `emptyOutputFallback` / `toolCallId`）。
        // 实测：兜底轮 assistant 在 `messages.jsonl` 带 `emptyOutputFallback:true`，但
        // `GET /v1/sessions/:id/messages` 返回 `metadata: null` ⇒ 前端无法区分系统兜底。
        // 内容仍以事件为准，这里只补齐元数据（与覆盖分支 `...proj` 对齐）。
        ...(proj?.metadata ? { metadata: proj.metadata } : {}),
      });
    }
  }

  // ③ 纯投影消息（events 无该消息 chunk，存量缺失）→ 直接取投影（评审 A2'）
  for (const proj of projections) {
    // 压缩区间内的投影 / 摘要投影 ⇒ 不回放（事件侧已折叠并合成 summary）
    if (isCompactedProjection(proj)) continue;
    if (!usedProjectionIds.has(proj.id) && !aggregated.has(proj.id)) {
      // B-2（2026-08-23）：投影兜底消息补排序键。
      // 2026-08-24 根因修复：lastEventSeq 缺失时不再硬排 0 置顶（导致"新消息
      // 显示在会话最前"），而是按消息 timestamp 在事件流时间轴中二分定位近似
      // seq，使消息归位到其真实发生时刻附近。
      result.push({
        ...proj,
        lastEventSeq: resolveFallbackSeq(proj, events),
        // FIX(2026-08-23)：同投影覆盖分支，读时归一化碎片化 blocks
        // D15/D16：纯投影兜底路径同样做工作流中断合成（重放期）
        blocks: markOrphanWorkflowBlocks(
          mergeAdjacentTextBlocks(proj.blocks ?? []),
          preserveActiveWorkflows
        ),
      });
    }
  }

  // A-3：压缩 summary 消息合成（复用 summaryMessageId，id 与投影一致；跳过 lastEventSeq 比对由 T-D 负责）
  for (const r of ranges) {
    // 2026-12-03：**仅当事件携带非空摘要**时才合成摘要消息。
    // Tier2 压缩事件没有摘要（summary=''），旧实现会为每个区间生成一条**空 assistant**
    // （真机 `session_mx750bpp9ba2bf2918` 出现 `compacted_1_21` / `compacted_205_3252`），
    // 污染 UI 历史与消息计数。
    if (typeof r.summary !== 'string' || r.summary.length === 0) continue;
    result.push({
      id: r.summaryMessageId ?? `compacted_${r.startSeq}_${r.endSeq}`,
      role: 'assistant',
      content: r.summary,
      timestamp: 0,
      lastEventSeq: r.endSeq, // 排序键：区间尾
      // 2026-12-06：结构化标记 —— 前端据此把摘要折叠为「历史摘要」，不再当助手回复原样渲染
      metadata: { compactionSummary: true },
      blocks: [
        {
          id: `blk_compacted_${r.startSeq}_${r.endSeq}`,
          type: 'text',
          content: r.summary ?? '',
          isStreaming: false,
        },
      ],
    });
  }

  // ④ 排序：**按首事件 seq**（2026-11-18，H1 `message-order-key-firstseq.md` 方案 B）
  //  - 事件聚合消息 → firstEventSeq（首事件）；缺失时回退 lastEventSeq（投影兜底/压缩摘要）
  //  - `lastEventSeq` 仍保留为**版本戳/墓碑**专用（投影覆盖比较、deletedRanges 过滤），禁用于排序
  // 旧实现按 lastEventSeq（最后事件）排序 ⇒ 任何"回合后才落盘的带 id 事件"（如 execution/*）
  // 都会把消息排到其后，真机 `c2c_9FF0…` 通道会话 8 轮问答全翻转。
  result.sort((a, b) => {
    const aSeq =
      typeof a.firstEventSeq === 'number'
        ? a.firstEventSeq
        : typeof a.lastEventSeq === 'number'
          ? a.lastEventSeq
          : 0;
    const bSeq =
      typeof b.firstEventSeq === 'number'
        ? b.firstEventSeq
        : typeof b.lastEventSeq === 'number'
          ? b.lastEventSeq
          : 0;
    if (aSeq !== bSeq) return aSeq - bSeq;
    // 同键（如无事件源消息）→ 按时间稳定兜底
    const ta = typeof a.timestamp === 'number' ? a.timestamp : 0;
    const tb = typeof b.timestamp === 'number' ? b.timestamp : 0;
    if (ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  // 2026-12-21：审批续跑会把同一 planId 的任务卡派生到多个助手消息（旧 1/3 + 新 3/3）
  // ⇒ 回放残留旧卡。同一 planId 只保留最新一张（保留旧消息本体与其他块）。
  const seenTodoPlanIds = new Set<string>();
  for (let i = result.length - 1; i >= 0; i--) {
    const blocks = result[i].blocks;
    if (!blocks || blocks.length === 0) continue;
    const kept: Array<Record<string, unknown>> = [];
    for (const block of blocks) {
      if (block.type !== 'todo') {
        kept.push(block);
        continue;
      }
      const planId = (block.taskCard as { planId?: unknown } | undefined)
        ?.planId;
      if (typeof planId !== 'string' || !planId) {
        kept.push(block);
        continue;
      }
      if (seenTodoPlanIds.has(planId)) continue;
      seenTodoPlanIds.add(planId);
      kept.push(block);
    }
    if (kept.length !== blocks.length) {
      result[i] = { ...result[i], blocks: kept };
    }
  }

  return result;
}

// ─── D7 事件投影统计（2026-08-24，对齐 deepseek-harness session-stats） ─────

/**
 * 事件投影统计（D7，2026-08-24）
 *
 * 基于事件流单遍扫描派生会话统计，与回放数出同源：
 * 消息数/工具调用（含终态分类）/轮次/压缩次数——不依赖 LLMTracker 内存聚合
 * 或 DataSessionStats 列表聚合，跨重启一致、可重放。
 *
 * 统计口径与派生器一致：压缩区间内事件不计入消息数；tool/canceled 计入中断。
 */
export interface EventSessionStats {
  /** 消息数（user + assistant，不含压缩 summary/纯投影兜底） */
  messageCount: number;
  /** 用户消息数 */
  userMessageCount: number;
  /** 助手消息数 */
  assistantMessageCount: number;
  /** 工具调用发起数（assistant/tool_call） */
  toolCallCount: number;
  /**
   * **被应答的**工具调用数（按 `toolCallId` 去重）。
   *
   * 2026-11-24（会话 `session_mwurduuh1b0b38db30`）：审批链路会为同一调用先后落两条
   * `tool/result`（`awaiting_approval` 占位 → 批准后真实结果）。事件日志**刻意保留两条**
   * 作为审计轨迹（见 `resumeMessageOrder.dedupeToolResults` 头注：只在发送模型前剔除），
   * 故此处按调用去重，避免出现「264 次调用 / 265 条结果」的假异常；
   * 额外条数见 {@link toolResultReplayCount}。
   */
  toolResultCount: number;
  /** 重放产生的**额外**结果条数（同一 `toolCallId` 的第 2..n 条；审计可见、统计不重复计） */
  toolResultReplayCount: number;
  /** 工具取消数（tool/canceled） */
  toolCanceledCount: number;
  /** 工具调用无终态数（孤儿：已发起但无 result/canceled） */
  toolOrphanCount: number;
  /** 轮次（turn）数：turn/start 计数 */
  turnCount: number;
  /** 上下文压缩次数（context/compaction phase=done） */
  compactionCount: number;
  /** 被压缩源消息事件数（sourceEventSeqs 累计，D6） */
  compactedSourceEventCount: number;
  /** 事件总量（含压缩区间） */
  eventCount: number;
}

/** 派生一致性校验结果（P2-7 / G4） */
export interface DerivationDiff {
  /** 基线（**纯事件**派生，不做投影覆盖）的消息 id 数 */
  derivedCount: number;
  /** 落盘投影（`messages.jsonl`）的消息 id 数 */
  projectedCount: number;
  /** **事件有、投影无** ⇒ 候选"消息未落盘"信号 */
  onlyInEvents: string[];
  /** **投影有、事件无** ⇒ 候选"投影残留/孤儿"信号 */
  onlyInProjections: string[];
  lastDerivedSeq: number | null;
  lastProjectedSeq: number | null;
  /** 两侧 id 集合是否一致（**事实报告**，不自动判为缺陷） */
  mismatch: boolean;
}

/**
 * P2-7 / G4（2026-09-25）：比对**纯事件派生基线**与**落盘投影**，输出事实差异。
 *
 * ⚠️ **语义边界（重要，避免误读）**：基线与投影来自**两条写入路径**，二者不一致
 * **未必**是缺陷（例如投影本身缺 v1 `messageId`、或压缩摘要只存在于事件侧）。
 * 本函数**只报告事实**，不判断"是否 bug"，也**不改写**任何数据
 * —— 自动修复会掩盖根因（CS05）。
 *
 * 取得基线的方式：`deriveMessagesFromEvents(events, [])`（`projections` 传空 ⇒ 不做投影覆盖）。
 */
export function diffDerivationMessages(
  baseline: Array<{ id: string; lastEventSeq?: number }>,
  projected: Array<{ id: string; lastEventSeq?: number }>
): DerivationDiff {
  const baselineIds = new Set(baseline.map((m) => m.id));
  const projectedIds = new Set(projected.map((m) => m.id));
  const onlyInEvents = [...baselineIds].filter((id) => !projectedIds.has(id));
  const onlyInProjections = [...projectedIds].filter(
    (id) => !baselineIds.has(id)
  );
  const maxSeq = (list: Array<{ lastEventSeq?: number }>): number | null =>
    list.length === 0
      ? null
      : list.reduce((acc, m) => Math.max(acc, m.lastEventSeq ?? 0), 0);

  return {
    derivedCount: baselineIds.size,
    projectedCount: projectedIds.size,
    onlyInEvents,
    onlyInProjections,
    lastDerivedSeq: maxSeq(baseline),
    lastProjectedSeq: maxSeq(projected),
    mismatch: onlyInEvents.length > 0 || onlyInProjections.length > 0,
  };
}

/** 从事件流投影会话统计（D7-1） */
export function deriveSessionStats(events: LiriEvent[]): EventSessionStats {
  const stats: EventSessionStats = {
    messageCount: 0,
    userMessageCount: 0,
    assistantMessageCount: 0,
    toolCallCount: 0,
    toolResultCount: 0,
    toolResultReplayCount: 0,
    toolCanceledCount: 0,
    toolOrphanCount: 0,
    turnCount: 0,
    compactionCount: 0,
    compactedSourceEventCount: 0,
    eventCount: events.length,
  };

  // 已进入终态的工具调用 id（tool/result 或 tool/canceled）→ 孤儿数反推
  const terminalToolCallIds = new Set<string>();
  const toolCallIds = new Set<string>();
  // 2026-11-24：结果按调用去重（审批重放的占位+真实结果 = 同一调用应答两次）
  const toolResultCallIds = new Set<string>();
  let toolResultEvents = 0;
  let toolResultUnkeyed = 0;

  for (const ev of events) {
    switch (ev.type) {
      case 'user/message':
        stats.userMessageCount++;
        stats.messageCount++;
        break;
      case 'assistant/text':
      case 'assistant/thinking':
      case 'assistant/tool_call':
        if (ev.type === 'assistant/tool_call') {
          stats.toolCallCount++;
          const d = ev.data as { toolCallId?: string };
          if (d.toolCallId) toolCallIds.add(d.toolCallId);
        } else if (
          ev.type === 'assistant/text' ||
          ev.type === 'assistant/thinking'
        ) {
          // 消息计数按消息归属去重：聚合循环同消息多 chunk 只计一次。
          // 此处按事件计粗口径会在 D7-2 精化（消息去重由调用方二次聚合）。
          // 简单方案：text/thinking 首事件计一条，后续同 messageId 跳过。
        }
        break;
      case 'tool/result': {
        toolResultEvents++;
        const d = ev.data as { toolCallId?: string };
        if (d.toolCallId) {
          terminalToolCallIds.add(d.toolCallId);
          toolResultCallIds.add(d.toolCallId);
        } else {
          // 无 id 的结果仍如实计数（不静默丢弃）；但无法参与去重
          toolResultUnkeyed++;
        }
        break;
      }
      case 'tool/canceled': {
        stats.toolCanceledCount++;
        const d = ev.data as { toolCallId?: string };
        if (d.toolCallId) terminalToolCallIds.add(d.toolCallId);
        break;
      }
      case 'turn/start':
        stats.turnCount++;
        break;
      case 'context/compaction': {
        const d = ev.data as { phase?: string };
        if (d.phase === 'done') {
          stats.compactionCount++;
          // 2026-12-04：`sourceEventSeqs` 是**信封级**字段（`LiriEvent.sourceEventSeqs`，
          // 见 events.ts「溯源引用」），不载荷内。原读 `data.sourceEventSeqs` 恒 undefined
          // ⇒ 本计数器永远为 0（真机 `session_mx750bpp9ba2bf2918` 5 条 done 事件读数 0）。
          stats.compactedSourceEventCount += ev.sourceEventSeqs?.length ?? 0;
        }
        break;
      }
      default:
        break;
    }
  }

  // 2026-11-24（会话 session_mwurduuh1b0b38db30）：结果计数按**调用**去重 ——
  // 审批占位（awaiting_approval）与批准后真实结果共享同一 toolCallId，事件日志刻意
  // 保留两条作审计轨迹（只在发送模型前由 `dedupeToolResults` 剔除）⇒ 这里计 1 条，
  // 多出的条数单独暴露为 toolResultReplayCount。
  stats.toolResultCount = toolResultCallIds.size + toolResultUnkeyed;
  stats.toolResultReplayCount = Math.max(
    0,
    toolResultEvents - toolResultCallIds.size - toolResultUnkeyed
  );

  // 孤儿数：已发起但无终态
  for (const id of toolCallIds) {
    if (!terminalToolCallIds.has(id)) stats.toolOrphanCount++;
  }

  // 助手消息数精化：按 messageId 去重（text/thinking/tool_call 同消息只计一次）
  const assistantMessageIds = new Set<string>();
  for (const ev of events) {
    if (
      ev.type === 'assistant/text' ||
      ev.type === 'assistant/text-batch' ||
      ev.type === 'assistant/thinking' ||
      ev.type === 'assistant/tool_call'
    ) {
      const d = ev.data as { messageId?: string };
      if (d.messageId) assistantMessageIds.add(d.messageId);
    }
  }
  stats.assistantMessageCount = assistantMessageIds.size;
  // messageCount 精化：user 按事件计（通常一消息一事件），assistant 按去重后并入
  stats.messageCount = stats.userMessageCount + stats.assistantMessageCount;

  return stats;
}
