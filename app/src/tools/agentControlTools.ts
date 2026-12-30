/**
 * 子代理控制面工具（Phase 2 Task 2-2，2026-12-26）
 *
 * 运行期注册（与 workflow 模板域同法，不进内置 82 工具生成物）：
 * `wait_agent` / `interrupt_agent` / `followup_task` / `resume_agent` / `close_agent`。
 * - 父子权限：interrupt/close 在调用者带 `agentId`（子代理嵌套）时校验目标为其后代；
 *   根会话调用交给 AgentTool.stopAgent 的既有归属/血缘链（fail-closed）。
 * - 等待不消费输入、不启动空闲代理；超时/被取消/完成如实返回。
 * - 依赖注入（backend/store/deliverMessage）⇒ 可单测，生产默认接 AgentTool + AgentRunStore + TeammateManager。
 */
import type { Tool, ToolUseContext } from '@modules/tools/types/Tool';
import type { ToolRiskClass } from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@modules/tools/types/ToolResult';
import {
  getToolRegistry,
  globalToolManager,
  registerRuntimeToolMeta,
} from '@modules/tools';
import { getToolAccessPort } from '@openliri/infra/utils/toolContract/toolAccessPort';
import { getAgentRunStore } from '@openliri/tool-agent';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tools:agentControl');

export interface AgentControlEntry {
  id: string;
  name?: string;
  type?: string;
  status?: string;
}

export interface AgentControlBackend {
  getActiveAgents(): AgentControlEntry[];
  stopAgent?(
    agentId: string,
    opts?: { requesterSessionId?: string; privileged?: boolean }
  ): boolean | Promise<boolean>;
  execute?(
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<{
    success?: boolean;
    status?: ToolExecutionStatus | string;
    error?: string;
    metadata?: Record<string, unknown>;
    executionId?: string;
  }>;
  /** 向活跃子代理信箱投递追加消息（AgentTool.deliverMessage；缺省回退 teammate 投递） */
  deliverMessage?(
    agentId: string,
    prompt: string,
    context?: ToolUseContext
  ):
    | {
        delivered: boolean;
        queued: boolean;
        reason?: string;
      }
    | Promise<{
        delivered: boolean;
        queued: boolean;
        reason?: string;
      }>;
}

export interface AgentControlRunRow {
  toolCallId: string;
  status: string;
  agentType?: string;
  name?: string;
  error?: string;
  parentAgentId?: string;
  agentPath?: string;
  depth?: number;
  /** 归属会话（跨会话控制校验；旧记录缺省时保持兼容放行） */
  sessionId?: string;
  /** issue #2027：role-store 原始角色键（agentType=custom 时恢复真实角色） */
  roleAgentId?: string;
}

export interface AgentControlDeps {
  getBackend(): AgentControlBackend | null;
  getRun(agentId: string): Promise<AgentControlRunRow | null>;
  listDescendants(agentId: string): Promise<AgentControlRunRow[]>;
  closeEdge(agentId: string): Promise<boolean>;
  deliverMessage(
    agentId: string,
    prompt: string,
    context?: ToolUseContext
  ): Promise<{ delivered: boolean; queued: boolean; reason?: string }>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

function defaultBackend(): AgentControlBackend | null {
  try {
    return getToolAccessPort().resolveAgentToolInstance() as unknown as AgentControlBackend | null;
  } catch {
    // @ignore-catch — 端口未注册 ⇒ 工具返回 env_unavailable，不伪造成功
    return null;
  }
}

function defaultDeps(): AgentControlDeps {
  // #2251：按调用时请求身份解析租户 AgentRunStore，禁止注册时捕获启动身份 DB
  return {
    getBackend: defaultBackend,
    getRun: async (id) => {
      const store = getAgentRunStore();
      return (await store.getRun(id)) as AgentControlRunRow | null;
    },
    listDescendants: async (id) => {
      const store = getAgentRunStore();
      return (await store.listDescendants(id)) as AgentControlRunRow[];
    },
    closeEdge: async (id) => {
      const store = getAgentRunStore();
      return store.closeEdge(id);
    },
    deliverMessage: async (agentId, prompt, context) => {
      const backend = defaultBackend();
      if (typeof backend?.deliverMessage === 'function') {
        const direct = await backend.deliverMessage(agentId, prompt, context);
        if (direct.delivered) return direct;
      }
      const { getTeammateManager } =
        await import('@modules/subagent/TeammateManager');
      const manager = getTeammateManager();
      const handle =
        manager.getTeammate(agentId) ?? manager.getTeammateByName(agentId);
      if (!handle) {
        return {
          delivered: false,
          queued: false,
          reason: `未找到可寻址 teammate: ${agentId}`,
        };
      }
      await manager.sendMessageToTeammate(handle.id, {
        id: `msg_${Date.now()}`,
        role: 'user',
        type: 'message',
        content: prompt,
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: {
          sender: context?.agentId ?? context?.sessionId ?? 'main',
          receiver: agentId,
        },
      } as never);
      return { delivered: true, queued: true };
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

function fail(
  toolName: string,
  message: string,
  failureKind:
    | 'tool_error'
    | 'not_found'
    | 'invalid_input'
    | 'permission_denied'
    | 'env_unavailable' = 'tool_error',
  code?: string
) {
  return {
    status: ToolExecutionStatus.FAILURE,
    success: false,
    failureKind,
    data: { success: false, error: message },
    output: message,
    errorOutput: message,
    error: code ? `${code}: ${message}` : message,
    executionTime: 0,
    executionId: `${toolName}_${Date.now()}`,
    toolName,
    timestamp: Date.now(),
    ...(code ? { metadata: { code } } : {}),
  };
}

function ok(toolName: string, data: unknown, output: string) {
  return {
    status: ToolExecutionStatus.SUCCESS,
    success: true,
    data,
    output,
    errorOutput: '',
    executionTime: 0,
    executionId: `${toolName}_${Date.now()}`,
    toolName,
    timestamp: Date.now(),
  };
}

function callerSessionId(context?: ToolUseContext): string | undefined {
  return context?.sessionId;
}

async function isAncestorAgent(
  deps: AgentControlDeps,
  callerAgentId: string,
  targetAgentId: string
): Promise<boolean> {
  let cursor: string | undefined = targetAgentId;
  const seen = new Set<string>();
  for (let depth = 0; depth < 64 && cursor; depth++) {
    if (cursor === callerAgentId) return true;
    if (seen.has(cursor)) return false;
    seen.add(cursor);
    const row = await deps.getRun(cursor);
    cursor = row?.parentAgentId;
  }
  return false;
}

/**
 * 统一控制权校验：
 * - 有 `agentId`（子代理嵌套）⇒ 目标必须是其后代；
 * - 仅 `sessionId`（根会话）⇒ 目标 run 若有归属会话必须一致（跨会话 fail-closed）；
 * - 无身份（CLI/测试直调）保持既有行为。
 */
async function callerCanControl(
  deps: AgentControlDeps,
  targetId: string,
  context?: ToolUseContext
): Promise<boolean> {
  if (context?.agentId) {
    return isAncestorAgent(deps, context.agentId, targetId);
  }
  const sessionId = context?.sessionId;
  if (!sessionId) return true;
  const row = await deps.getRun(targetId);
  return !row?.sessionId || row.sessionId === sessionId;
}

function normalizeTimeoutMs(value: unknown): number {
  // #2024：仅接受 number，避免 null/''/false 被 Number() 强转为 0ms
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 30_000;
  }
  return Math.min(Math.floor(value), 300_000);
}

const AGENT_CONTROL_OUTPUT_JSON_SCHEMA = {
  type: 'object' as const,
  properties: {
    success: { type: 'boolean' },
    status: { type: 'string' },
    agentId: { type: 'string' },
    previousAgentId: { type: 'string' },
    error: { type: 'string' },
    elapsedMs: { type: 'number' },
    active: { type: 'string' },
    interrupted: { type: 'boolean' },
    resumed: { type: 'boolean' },
    delivered: { type: 'boolean' },
    queued: { type: 'boolean' },
    reason: { type: 'string' },
    // #2388：close_agent 实际返回 closed/stopped 两个 string[]
    closed: { type: 'array', items: { type: 'string' } },
    stopped: { type: 'array', items: { type: 'string' } },
  },
};

function baseToolMeta(name: string, description: string) {
  return {
    name,
    description,
    outputJsonSchema: AGENT_CONTROL_OUTPUT_JSON_SCHEMA,
    aliases: [],
    searchTips: ['agent', 'subagent', 'control'],
    isEnabled: () => true,
    isReadOnly: () => false,
    riskClassFor: (_input: Record<string, unknown>): ToolRiskClass => 'write',
    isDestructive: () => false,
    isConcurrencySafe: () => false,
  };
}

export function createAgentControlTools(
  deps: AgentControlDeps = defaultDeps()
): Tool[] {
  const waitAgent: Tool = {
    ...baseToolMeta(
      'wait_agent',
      'Wait for an active subagent to finish (timeout; treats user/caller cancellation as cancelled). Does not consume inbox input or start idle agents.'
    ),
    params: [
      {
        name: 'agentId',
        type: 'string',
        description: '目标子代理运行 id',
        required: true,
      },
      {
        name: 'timeoutMs',
        type: 'number',
        description: '最长等待毫秒（默认 30000，上限 300000）',
        required: false,
      },
    ],
    isReadOnly: () => true,
    riskClassFor: () => 'read',
    async execute(input: Record<string, unknown>, context?: ToolUseContext) {
      const agentId =
        typeof input.agentId === 'string' ? input.agentId.trim() : '';
      if (!agentId) {
        return fail('wait_agent', 'agentId 必填', 'invalid_input');
      }
      if (!(await callerCanControl(deps, agentId, context))) {
        return fail(
          'wait_agent',
          `调用者无权等待 ${agentId}（非其后代或归属会话不一致）`,
          'permission_denied',
          'AGENT_WAIT_FORBIDDEN'
        );
      }
      const timeoutMs = normalizeTimeoutMs(input.timeoutMs);
      const startedAt = deps.now();
      const signal = context?.abortController?.signal;
      for (;;) {
        if (signal?.aborted) {
          return ok(
            'wait_agent',
            {
              status: 'cancelled',
              agentId,
              elapsedMs: deps.now() - startedAt,
            },
            `wait_agent ${agentId}: cancelled`
          );
        }
        const backend = deps.getBackend();
        // #2389：控制面不可用立即 fail-fast，不等待 timeout 伪装 not_found
        if (!backend) {
          return fail('wait_agent', 'Agent 控制面不可用', 'env_unavailable');
        }
        const active = backend.getActiveAgents().find((a) => a.id === agentId);
        if (active) {
          if (deps.now() - startedAt >= timeoutMs) {
            return ok(
              'wait_agent',
              {
                status: 'timeout',
                agentId,
                elapsedMs: deps.now() - startedAt,
                active: active.status ?? 'running',
              },
              `wait_agent ${agentId}: timeout (still ${active.status ?? 'running'})`
            );
          }
          await deps.sleep(
            Math.min(50, Math.max(0, timeoutMs - (deps.now() - startedAt)))
          );
          continue;
        }
        const row = await deps.getRun(agentId);
        if (row) {
          if (row.status === 'completed') {
            return ok(
              'wait_agent',
              {
                status: 'completed',
                agentId,
                elapsedMs: deps.now() - startedAt,
              },
              `wait_agent ${agentId}: completed`
            );
          }
          if (row.status === 'failed') {
            return ok(
              'wait_agent',
              {
                status: 'failed',
                agentId,
                error: row.error,
                elapsedMs: deps.now() - startedAt,
              },
              `wait_agent ${agentId}: failed${row.error ? ` (${row.error})` : ''}`
            );
          }
          if (row.status === 'unknown') {
            return ok(
              'wait_agent',
              {
                status: 'unknown',
                agentId,
                elapsedMs: deps.now() - startedAt,
              },
              `wait_agent ${agentId}: unknown`
            );
          }
          if (deps.now() - startedAt >= timeoutMs) {
            return ok(
              'wait_agent',
              {
                status: 'timeout',
                agentId,
                elapsedMs: deps.now() - startedAt,
                active: row.status,
              },
              `wait_agent ${agentId}: timeout (status=${row.status})`
            );
          }
          await deps.sleep(
            Math.min(50, Math.max(0, timeoutMs - (deps.now() - startedAt)))
          );
          continue;
        }
        if (deps.now() - startedAt >= timeoutMs) {
          return ok(
            'wait_agent',
            {
              status: 'not_found',
              agentId,
              elapsedMs: deps.now() - startedAt,
            },
            `wait_agent ${agentId}: not found`
          );
        }
        await deps.sleep(
          Math.min(50, Math.max(0, timeoutMs - (deps.now() - startedAt)))
        );
      }
    },
    getInfo() {
      return {
        name: this.name,
        description: this.description,
        params: this.params,
        aliases: this.aliases,
        searchTips: this.searchTips,
        enabled: true,
        readOnly: true,
        destructive: false,
        concurrencySafe: false,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: AGENT_CONTROL_OUTPUT_JSON_SCHEMA,
      };
    },
  };

  const interruptAgent: Tool = {
    ...baseToolMeta(
      'interrupt_agent',
      // #2396：与实现一致 —— stopAgent 取消整个 run 并丢弃信箱
      'Cancel the entire descendant subagent run (root/ancestor only). In-flight work stops, queued messages are discarded, and task ownership ends.'
    ),
    params: [
      {
        name: 'agentId',
        type: 'string',
        description: '目标子代理运行 id',
        required: true,
      },
      {
        name: 'reason',
        type: 'string',
        description: '中断原因（仅记录）',
        required: false,
      },
    ],
    isDestructive: () => true,
    async execute(input: Record<string, unknown>, context?: ToolUseContext) {
      const agentId =
        typeof input.agentId === 'string' ? input.agentId.trim() : '';
      if (!agentId) {
        return fail('interrupt_agent', 'agentId 必填', 'invalid_input');
      }
      const backend = deps.getBackend();
      if (!backend || typeof backend.stopAgent !== 'function') {
        return fail('interrupt_agent', 'Agent 控制面不可用', 'env_unavailable');
      }
      // issue #685：与其他控制工具同源 —— 嵌套走祖先链、根会话走目标 run 归属会话校验；
      // 拒绝时不得触达 backend.stopAgent。
      if (!(await callerCanControl(deps, agentId, context))) {
        return fail(
          'interrupt_agent',
          `调用者无权中断 ${agentId}（非其后代或归属会话不一致）`,
          'permission_denied',
          'AGENT_INTERRUPT_FORBIDDEN'
        );
      }
      const stopped = await backend.stopAgent(agentId, {
        ...(callerSessionId(context)
          ? { requesterSessionId: callerSessionId(context) }
          : {}),
      });
      if (!stopped) {
        return fail(
          'interrupt_agent',
          `无法中断 ${agentId}（不存在、已结束或无权）`,
          'permission_denied',
          'AGENT_INTERRUPT_FORBIDDEN'
        );
      }
      logger.info('子代理当前轮次已受理中断', {
        agentId,
        by: context?.agentId ?? context?.sessionId,
        reason: typeof input.reason === 'string' ? input.reason : undefined,
      });
      return ok(
        'interrupt_agent',
        { agentId, interrupted: true },
        `interrupt_agent ${agentId}: accepted`
      );
    },
    getInfo() {
      return {
        name: this.name,
        description: this.description,
        params: this.params,
        aliases: this.aliases,
        searchTips: this.searchTips,
        enabled: true,
        readOnly: false,
        destructive: true,
        concurrencySafe: false,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: AGENT_CONTROL_OUTPUT_JSON_SCHEMA,
      };
    },
  };

  const closeAgent: Tool = {
    ...baseToolMeta(
      'close_agent',
      'Close a subagent and all its descendants: interrupt active runs, release concurrency slots via settlement, and close persisted parent-child edges.'
    ),
    params: [
      {
        name: 'agentId',
        type: 'string',
        description: '目标子代理运行 id',
        required: true,
      },
    ],
    isDestructive: () => true,
    async execute(input: Record<string, unknown>, context?: ToolUseContext) {
      const agentId =
        typeof input.agentId === 'string' ? input.agentId.trim() : '';
      if (!agentId) {
        return fail('close_agent', 'agentId 必填', 'invalid_input');
      }
      const backend = deps.getBackend();
      const targetRow = await deps.getRun(agentId);
      const activeExists = (backend?.getActiveAgents() ?? []).some(
        (a) => a.id === agentId
      );
      if (!targetRow && !activeExists) {
        return fail(
          'close_agent',
          `子代理不存在: ${agentId}`,
          'not_found',
          'AGENT_NOT_FOUND'
        );
      }
      if (!(await callerCanControl(deps, agentId, context))) {
        return fail(
          'close_agent',
          `调用者无权关闭 ${agentId}（非其后代或归属会话不一致）`,
          'permission_denied',
          'AGENT_CLOSE_FORBIDDEN'
        );
      }
      const descendants = await deps.listDescendants(agentId);
      const ids = [agentId, ...descendants.map((row) => row.toolCallId)];
      const closed: string[] = [];
      const stopped: string[] = [];
      for (const id of ids) {
        // issue #2595：已关闭边不再重复报告/停止旧 run
        const didClose = await deps.closeEdge(id);
        if (!didClose) continue;
        closed.push(id);
        if (backend && typeof backend.stopAgent === 'function') {
          let okStop = false;
          try {
            okStop = await backend.stopAgent(id, {
              ...(callerSessionId(context)
                ? { requesterSessionId: callerSessionId(context) }
                : {}),
            });
          } catch {
            // @ignore-catch — 单个后代停止失败不影响其余后代关闭
            okStop = false;
          }
          if (okStop) stopped.push(id);
        }
      }
      logger.info('子代理关闭', { agentId, closed, stopped });
      return ok(
        'close_agent',
        { agentId, closed, stopped },
        `close_agent ${agentId}: closed ${closed.length} (stopped ${stopped.length})`
      );
    },
    getInfo() {
      return {
        name: this.name,
        description: this.description,
        params: this.params,
        aliases: this.aliases,
        searchTips: this.searchTips,
        enabled: true,
        readOnly: false,
        destructive: true,
        concurrencySafe: false,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: AGENT_CONTROL_OUTPUT_JSON_SCHEMA,
      };
    },
  };

  const followupTask: Tool = {
    ...baseToolMeta(
      'followup_task',
      'Send a follow-up task to an idle/running subagent; when it is running the message is queued for the next message boundary.'
    ),
    params: [
      {
        name: 'agentId',
        type: 'string',
        description: '目标子代理运行 id',
        required: true,
      },
      {
        name: 'prompt',
        type: 'string',
        description: '追加任务内容',
        required: true,
      },
    ],
    async execute(input: Record<string, unknown>, context?: ToolUseContext) {
      const agentId =
        typeof input.agentId === 'string' ? input.agentId.trim() : '';
      const prompt =
        typeof input.prompt === 'string' ? input.prompt.trim() : '';
      if (!agentId || !prompt) {
        return fail('followup_task', 'agentId 与 prompt 必填', 'invalid_input');
      }
      const backend = deps.getBackend();
      const activeAgents = backend?.getActiveAgents() ?? [];
      // issue #1220：id 精确命中优先；按名称寻址必须唯一，多义 fail-closed 防误投
      const byId = activeAgents.filter((a) => a.id === agentId);
      const matches =
        byId.length > 0 ? byId : activeAgents.filter((a) => a.name === agentId);
      if (matches.length === 0) {
        return fail(
          'followup_task',
          `子代理 ${agentId} 当前不在活跃态，无法派发追加任务（请用 resume_agent 或重新委派）`,
          'invalid_input',
          'AGENT_NOT_ACTIVE'
        );
      }
      if (matches.length > 1) {
        return fail(
          'followup_task',
          `存在多个同名活跃子代理 ${agentId}，请使用 agentId 精确指定`,
          'invalid_input',
          'AGENT_AMBIGUOUS'
        );
      }
      const matched = matches[0];
      if (!(await callerCanControl(deps, matched.id, context))) {
        return fail(
          'followup_task',
          `调用者无权向 ${agentId} 派发追加任务（非其后代或归属会话不一致）`,
          'permission_denied',
          'AGENT_FOLLOWUP_FORBIDDEN'
        );
      }
      // issue #670：统一投递到已通过归属校验的 matched.id（避免按 name 二次解析落到
      // 另一个同名/未校验的活跃 run）
      const result = await deps.deliverMessage(matched.id, prompt, context);
      if (!result.delivered) {
        return fail(
          'followup_task',
          result.reason ?? `无法投递到 ${matched.id}`,
          'env_unavailable',
          'AGENT_DELIVERY_FAILED'
        );
      }
      return ok(
        'followup_task',
        { agentId: matched.id, delivered: true, queued: result.queued },
        `followup_task ${matched.id}: ${result.queued ? 'queued' : 'delivered'}`
      );
    },
    getInfo() {
      return {
        name: this.name,
        description: this.description,
        params: this.params,
        aliases: this.aliases,
        searchTips: this.searchTips,
        enabled: true,
        readOnly: false,
        destructive: false,
        concurrencySafe: false,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: AGENT_CONTROL_OUTPUT_JSON_SCHEMA,
      };
    },
  };

  const resumeAgent: Tool = {
    ...baseToolMeta(
      'resume_agent',
      'Resume a previously finished subagent by starting a continuation run with the supplied prompt (new agentId; old run record remains immutable).'
    ),
    params: [
      {
        name: 'agentId',
        type: 'string',
        description: '要恢复的历史子代理 id',
        required: true,
      },
      {
        name: 'prompt',
        type: 'string',
        description: '续跑指令',
        required: true,
      },
    ],
    isDestructive: () => false,
    async execute(input: Record<string, unknown>, context?: ToolUseContext) {
      const agentId =
        typeof input.agentId === 'string' ? input.agentId.trim() : '';
      const prompt =
        typeof input.prompt === 'string' ? input.prompt.trim() : '';
      if (!agentId || !prompt) {
        return fail('resume_agent', 'agentId 与 prompt 必填', 'invalid_input');
      }
      const row = await deps.getRun(agentId);
      if (!row) {
        return fail(
          'resume_agent',
          `历史子代理不存在: ${agentId}`,
          'not_found',
          'AGENT_NOT_FOUND'
        );
      }
      if (!(await callerCanControl(deps, agentId, context))) {
        return fail(
          'resume_agent',
          `调用者无权恢复 ${agentId}（非其后代或归属会话不一致）`,
          'permission_denied',
          'AGENT_RESUME_FORBIDDEN'
        );
      }
      const backend = deps.getBackend();
      if (!backend || typeof backend.execute !== 'function') {
        return fail('resume_agent', 'Agent 执行面不可用', 'env_unavailable');
      }
      // issue #919：续跑只针对已结束的历史 run；活跃目标应走 followup/wait/interrupt，
      // 否则会派生第二个并发续跑。持久行状态与后端活跃投影任一命中都 fail-closed。
      const activeStatus =
        row.status === 'running' || row.status === 'cancel_requested';
      const stillActive = (backend.getActiveAgents() ?? []).some(
        (a) => a.id === agentId
      );
      if (activeStatus || stillActive) {
        return fail(
          'resume_agent',
          `子代理 ${agentId} 仍在运行中，无法续跑（请先等待结束或使用 interrupt_agent/close_agent）`,
          'invalid_input',
          'AGENT_ALREADY_ACTIVE'
        );
      }
      // issue #659：台账 agentType 可能是内部伪类型（fork/custom），不是可解析的
      // subagent_type —— 回传会被描述符解析链 fail-closed 拒绝；此类运行时省略该字段。
      const rawType =
        typeof row.agentType === 'string' ? row.agentType.trim() : '';
      const loweredType = rawType.toLowerCase();
      const storedRole =
        typeof row.roleAgentId === 'string' ? row.roleAgentId.trim() : '';
      const resumeType =
        storedRole ||
        (rawType && loweredType !== 'fork' && loweredType !== 'custom'
          ? rawType
          : undefined);
      // issue #2606：AgentTool 校验 description.length <= 100，历史 name 过长时
      // 拼接后的描述会超限导致续跑必然校验失败 ⇒ 按 100 字符预算截断。
      const rawDescription = `resume ${row.name ?? agentId}`;
      const description =
        rawDescription.length > 100
          ? rawDescription.slice(0, 100)
          : rawDescription;
      const result = await backend.execute(
        {
          description,
          prompt,
          ...(resumeType ? { subagent_type: resumeType } : {}),
        },
        context as ToolUseContext
      );
      // issue #2605：生产 AgentTool 失败结果只带 status=FAILURE（无 success 字段），
      // 仅判 success===false 会把失败当成功 ⇒ 同时识别 status 与仅 error 结果。
      const failed =
        result.success === false ||
        result.status === ToolExecutionStatus.FAILURE ||
        (result.success !== true &&
          typeof result.error === 'string' &&
          result.error.trim().length > 0);
      if (failed) {
        return fail(
          'resume_agent',
          result.error ?? '恢复执行失败',
          'tool_error',
          'AGENT_RESUME_FAILED'
        );
      }
      const newAgentId =
        (typeof result.metadata?.agentId === 'string'
          ? result.metadata.agentId
          : result.executionId) ?? undefined;
      logger.info('子代理续跑已启动', { previousAgentId: agentId, newAgentId });
      return ok(
        'resume_agent',
        { resumed: true, previousAgentId: agentId, agentId: newAgentId },
        `resume_agent ${agentId}: started ${newAgentId ?? 'new run'}`
      );
    },
    getInfo() {
      return {
        name: this.name,
        description: this.description,
        params: this.params,
        aliases: this.aliases,
        searchTips: this.searchTips,
        enabled: true,
        readOnly: false,
        destructive: false,
        concurrencySafe: false,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: AGENT_CONTROL_OUTPUT_JSON_SCHEMA,
      };
    },
  };

  return [waitAgent, interruptAgent, followupTask, resumeAgent, closeAgent];
}

/** 注册控制面工具（幂等；由 `entrypoints/init.ts` 启动接线调用） */
export function registerAgentControlTools(deps?: AgentControlDeps): boolean {
  const tools = createAgentControlTools(deps);
  let registered = false;
  const registry = getToolRegistry();
  for (const tool of tools) {
    registerRuntimeToolMeta(tool.name, {
      category: 'agent',
      pack: 'tool-agent',
      riskClass: tool.name === 'wait_agent' ? 'read' : 'write',
      riskPerAction: false,
      readOnly: tool.name === 'wait_agent',
      destructive:
        tool.name === 'interrupt_agent' || tool.name === 'close_agent',
      idempotent: tool.name === 'wait_agent' || tool.name === 'close_agent',
    });
    if (registry.getTool(tool.name)) continue;
    globalToolManager.registerTool(tool);
    registered = true;
  }
  if (registered) {
    logger.info('子代理控制面工具已注册', {
      tools: tools.map((tool) => tool.name),
    });
  }
  return registered;
}
