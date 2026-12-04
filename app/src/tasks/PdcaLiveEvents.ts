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
 * PdcaLiveEvents — PDCA 独立事件通道（OBS，M1a，2026-09-04）
 *
 * 事件契约 + JSON 安全载荷构造（无 undefined，规避 D1 无损校验教训，见 F2）。
 * 传输复用既有全局 SSE（broadcastEvent → /v1/events `event: <type>`），
 * 前端 orchestrationStore 按命名空间订阅（M1b）。
 *
 * 设计评审：dev_docs/OBS事件通道设计评审-20260904.md §四/§五。
 * 会话消息只落 complete/fail 摘要；phase/tool 心跳不落盘（由调用方保证）。
 */

/** PDCA 独立通道事件类型（命名空间 pdca） */
export type PdcaLiveEventType =
  | 'pdca:stage:start'
  | 'pdca:stage:phase'
  | 'pdca:stage:complete'
  | 'pdca:stage:fail'
  | 'pdca:tool:executed'
  | 'pdca:decision'
  // B1（2026-09-06，P0-2）：自动启动信号——普通会话命中执行意图被自动升级
  // （自动建项目 + launch）时广播，前端据此显示"已进入执行模式"banner/徽标
  | 'pdca:auto_launched';

/** 归属字段（编排视图按任一过滤；PDL 快速路径无 taskId 时用 planId） */
export interface PdcaLiveCore {
  taskId?: string;
  planId?: string;
  projectId?: string;
  sessionId?: string;
}

/** 进度载荷（M1a 支持字段；后续按需扩展） */
export interface PdcaLiveData {
  stage?: 'plan' | 'execute' | 'review' | 'decide';
  stepId?: string;
  status?: 'started' | 'running' | 'completed' | 'failed' | 'cancelled';
  percent?: number;
  completedSteps?: number;
  totalSteps?: number;
  failedSteps?: number;
  currentStep?: string;
  toolSummary?: string;
  tokenCost?: number;
  durationMs?: number;
  message?: string;
  /** M3：分流决策（pdl | stage-chain | code-mode | skipped）与原因 */
  decision?: string;
  reasons?: string[];
}

/**
 * P2-A（2026-09-17）：聊天正文内嵌卡片的快照数据。
 * 只落启动快照（assistant/pdca_workflow 富块事件承载）；实时阶段进度走 pdca:* 事件。
 */
export interface PdcaWorkflowProgressData {
  decision: 'pdl' | 'stage-chain' | 'research';
  stage?: 'plan' | 'execute' | 'review' | 'decide';
  status?: 'started' | 'running' | 'completed' | 'failed';
  message: string;
  projectId?: string;
  reasons?: string[];
}

/** 省略 undefined 键（浅层，用于保证 JSON 安全） */
function omitUndefined<T extends object>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

/**
 * 构造事件载荷（纯函数，可单测）
 */
export function buildPdcaLivePayload(
  type: PdcaLiveEventType,
  time: number,
  core: PdcaLiveCore,
  data: PdcaLiveData
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    type,
    time,
    ...omitUndefined(core),
    data: omitUndefined(data),
  };
}

/** P1-4：需要写入项目快照的事件类型（阶段/终态；工具心跳不写） */
const SNAPSHOT_EVENT_TYPES = new Set<string>([
  'pdca:stage:phase',
  'pdca:stage:complete',
  'pdca:stage:fail',
]);

/** 子阶段 taskId（`pdca_<root>_<phase>`）归并到主链，便于回查父级 checkpoint */
function rootPdcaTaskId(taskId: string): string {
  const parts = taskId.split('_');
  return parts[0] === 'pdca' && parts.length > 2
    ? `${parts[0]}_${parts[1]}`
    : taskId;
}

/**
 * P1-4：事件 → 项目快照（fire-and-forget）。
 *
 * `projectId` 优先取事件 core；缺失时（部分阶段链 emit 未带）从主链 checkpoint
 * 回查。写入失败只影响上下文摘要，不影响编排（见 `persistProjectPdcaSnapshot`）。
 */
async function persistSnapshotFromEvent(
  type: PdcaLiveEventType,
  core: PdcaLiveCore,
  data: PdcaLiveData
): Promise<void> {
  if (!SNAPSHOT_EVENT_TYPES.has(type)) return;

  let projectId = core.projectId;
  if (!projectId && core.taskId) {
    const { readPdcaCheckpoint } = await import('./PdcaWorkItemBridge');
    const checkpoint = await readPdcaCheckpoint(rootPdcaTaskId(core.taskId));
    projectId =
      typeof checkpoint?.projectId === 'string'
        ? checkpoint.projectId
        : undefined;
  }
  if (!projectId) return;

  const stage =
    typeof data.stage === 'string' ? (data.stage as string) : undefined;
  const status =
    typeof data.status === 'string' ? (data.status as string) : undefined;
  const { persistProjectPdcaSnapshot } =
    await import('../workspace/projectPdcaSnapshot');
  persistProjectPdcaSnapshot({
    projectId,
    ...(core.taskId ? { taskId: core.taskId } : {}),
    ...(stage ? { stage } : {}),
    ...(status ? { status } : {}),
    awaitingApproval:
      status === 'plan_pending' ||
      status === 'stage_awaiting_approval' ||
      stage === 'plan_pending',
    failed: type === 'pdca:stage:fail' || status === 'failed',
  });
}

/**
 * 广播 PDCA 独立通道事件（懒加载 broadcastEvent 避免循环依赖；失败不影响任务）
 */
export async function emitPdcaLiveEvent(
  type: PdcaLiveEventType,
  core: PdcaLiveCore,
  data: PdcaLiveData
): Promise<void> {
  try {
    const { broadcastEvent } = await import('@modules/infrastructure');
    broadcastEvent(type, buildPdcaLivePayload(type, Date.now(), core, data));
  } catch {
    // @ignore-catch — 事件广播失败不影响任务执行（CS03）
  }

  // P1-4：快照写入与广播解耦（各自失败互不影响）
  void persistSnapshotFromEvent(type, core, data).catch(() => {
    // @ignore-catch — 快照写失败不影响编排；细节由 persistProjectPdcaSnapshot 记 warn
  });
}

/** PDCA 实时事件的「已取消」状态词（**唯一来源**，避免调用方裸写状态字面量） */
export const PDCA_LIVE_STATUS_CANCELLED: PdcaLiveData['status'] = 'cancelled';

/**
 * P2-E（2026-11-24）：abort 在「无在飞编排器」时就地收口后的终态广播。
 *
 * 服务层（`infrastructure`）不依赖 `tasks` 域 —— 由入口 `main.ts` 把它装配进
 * `setPdcaAbortSettledHook`，事件名/状态词因此只在本文件出现一次。
 */
export function notifyPdcaAbortSettled(input: {
  taskId: string;
  planId?: string;
  sessionId?: string;
  message: string;
}): void {
  void emitPdcaLiveEvent(
    'pdca:stage:complete',
    {
      taskId: input.taskId,
      planId: input.planId,
      sessionId: input.sessionId,
    },
    {
      stage: 'execute',
      status: PDCA_LIVE_STATUS_CANCELLED,
      message: input.message,
    }
  );
}
