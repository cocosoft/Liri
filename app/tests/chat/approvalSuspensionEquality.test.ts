/**
 * S2-b-1（2026-11-30，口径 B）：审批「调用级挂起」快照的**等式前提**。
 *
 * 口径 B：有快照 ≠ 命中。续跑侧把「快照（暂停时 loop 实际输入）」与
 * 「现状重建（`session.messages` 全量投影）」都送进**同一套** 过滤 → 去重 → 排序，
 * 只有两者逐字节（canonical JSON）相等才允许命中；不等 ⇒ miss，走原重建路径。
 *
 * 本测试用真实实现（流式构建器 + 工具轮构建器 + 续跑归一）钉住三条事实：
 *  ① 同一轮第一个工具就在等审批 ⇒ 两条管线相等 ⇒ **可命中**；
 *  ② 同一轮里已有工具落定 ⇒ 快照是纯文本、落盘是内容块 JSON ⇒ **不相等 ⇒ 必须 miss**；
 *  ③ 快照里含循环注入的 system 提示 ⇒ **不相等 ⇒ 必须 miss**。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { Message } from '@modules/session/types/message.js';
import type { ToolResult } from '@modules/session/types/tool.js';
import { ChatStreamMessageLifecycle } from '../../src/chat/pipeline/streamMessageLifecycle';
import {
  normalizeResumeApiMessages,
  sessionMessagesToApiMessages,
} from '../../src/chat/manager/resumeMessageOrder';
import {
  canonicalJson,
  takeSuspensionForResume,
  type AppendSuspensionEvent,
} from '../../src/chat/manager/resumeSuspension';
import { saveApprovalSuspensionSnapshot } from '../../src/chat/services/approvalSuspension';
import { getSessionSuspensionRegistry } from '../../src/chat/services/SessionSuspensionRegistry';

const SESSION_ID = 'session-suspension-equality';

const userMsg = { id: 'm-user', role: 'user', content: '把构建修好' };

/** 本轮助手消息：声明一个待审批调用（`call_read`） */
const assistantAwaitingRead = {
  id: 'm-assistant',
  role: 'assistant',
  content: '我先读构建日志',
  metadata: {
    tool_calls: [
      {
        id: 'call_read',
        type: 'function',
        function: { name: 'file_read', arguments: '{"path":"build.log"}' },
      },
    ],
  },
};

/**
 * 工具结果消息的**落盘形状**：`MessageService.createToolResultMessage` 产出
 * `content: ContentBlock[]`（不是纯文本）——续跑投影时会被 `JSON.stringify`，
 * 而工具轮构建器写进 loop 的是纯文本。二者形状差异正是口径 B 要拦的风险。
 */
function persistedToolResult(id: string, value: string) {
  return {
    id: `m-tool-${id}`,
    role: 'tool',
    toolCallId: id,
    content: [{ type: 'tool_result', value, toolCallId: id }],
  };
}

function makeLifecycle(): ChatStreamMessageLifecycle {
  return new ChatStreamMessageLifecycle({
    setLastStreamBuildWindowed: () => {},
    setLastStreamBuildCodeContext: () => {},
    getLastStreamBuildCodeContext: () => false,
    getCurrentSessionId: () => SESSION_ID,
  });
}

interface CallSpec {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

interface ResultSpec {
  call: CallSpec;
  result: ToolResult;
}

/** 模拟暂停时的快照：该轮起始输入 + 工具轮回填（`ReActToolLoop` 的 `loopState.messages`） */
async function buildSuspensionSnapshot(params: {
  base: unknown[];
  assistant: unknown;
  calls: CallSpec[];
  results: ResultSpec[];
}): Promise<Array<Record<string, unknown>>> {
  const lifecycle = makeLifecycle();
  const baseApi = await lifecycle.buildApiMessagesForStream(
    params.base as Message[]
  );
  return lifecycle.buildToolRoundMessages(
    baseApi,
    params.assistant as Message,
    params.calls,
    params.results.map((r) => ({
      normalizedToolCall: r.call,
      result: r.result,
    }))
  );
}

function pendingApprovalResult(call: CallSpec): ToolResult {
  return {
    toolCallId: call.id,
    toolName: call.name,
    sessionId: SESSION_ID,
    result: { pendingApproval: true, inboxId: `inbox-${call.id}` },
  };
}

function successResult(call: CallSpec, value: string): ToolResult {
  return {
    toolCallId: call.id,
    toolName: call.name,
    sessionId: SESSION_ID,
    result: value,
  };
}

/** 常见形态夹具：首轮首个工具就等审批（快照与现状重建相等） */
async function firstCallAwaitingFixture(): Promise<{
  snapshot: Array<Record<string, unknown>>;
  replayIds: Set<string>;
  rebuilt: readonly Record<string, unknown>[];
  fromSnapshot: readonly Record<string, unknown>[];
}> {
  const call: CallSpec = {
    id: 'call_read',
    name: 'file_read',
    arguments: { path: 'build.log' },
  };
  const snapshot = await buildSuspensionSnapshot({
    base: [userMsg],
    assistant: assistantAwaitingRead,
    calls: [call],
    results: [{ call, result: pendingApprovalResult(call) }],
  });
  const session = [
    userMsg,
    assistantAwaitingRead,
    persistedToolResult('call_read', '{"status":"awaiting_approval"}'),
  ];
  const replayIds = new Set(['call_read']);
  const rebuilt = normalizeResumeApiMessages(
    sessionMessagesToApiMessages(session),
    replayIds
  );
  const fromSnapshot = normalizeResumeApiMessages(snapshot, replayIds);
  return { snapshot, replayIds, rebuilt, fromSnapshot };
}

describe('口径 B：快照 vs 现状重建（逐字节相等才允许命中）', () => {
  it('同一轮第一个工具在等审批 ⇒ 两条管线相等（可命中，占位结果两侧都被剔除）', async () => {
    const { rebuilt, fromSnapshot } = await firstCallAwaitingFixture();

    // 占位结果被剔除（快照侧靠顶层 tool_call_id，会话侧靠 content 块 / toolCallId）
    expect(rebuilt).toHaveLength(2);
    expect(fromSnapshot).toHaveLength(2);
    expect(canonicalJson(fromSnapshot)).toBe(canonicalJson(rebuilt));
  });

  it('同一轮已有工具落定 ⇒ 落盘内容块 vs 快照纯文本 ⇒ 不相等（必须 miss）', async () => {
    const readCall: CallSpec = {
      id: 'call_read',
      name: 'file_read',
      arguments: { path: 'build.log' },
    };
    const bashCall: CallSpec = {
      id: 'call_bash',
      name: 'bash',
      arguments: { command: 'bun run build' },
    };
    const assistant = {
      ...assistantAwaitingRead,
      metadata: {
        tool_calls: [
          {
            id: 'call_read',
            type: 'function',
            function: { name: 'file_read', arguments: '{"path":"build.log"}' },
          },
          {
            id: 'call_bash',
            type: 'function',
            function: {
              name: 'bash',
              arguments: '{"command":"bun run build"}',
            },
          },
        ],
      },
    };
    const session = [
      userMsg,
      assistant,
      persistedToolResult('call_read', '构建日志内容'),
      persistedToolResult('call_bash', '{"status":"awaiting_approval"}'),
    ];
    const replayIds = new Set(['call_bash']);

    const snapshot = await buildSuspensionSnapshot({
      base: [userMsg],
      assistant,
      calls: [readCall, bashCall],
      results: [
        { call: readCall, result: successResult(readCall, '构建日志内容') },
        { call: bashCall, result: pendingApprovalResult(bashCall) },
      ],
    });

    const rebuilt = normalizeResumeApiMessages(
      sessionMessagesToApiMessages(session),
      replayIds
    );
    const fromSnapshot = normalizeResumeApiMessages(snapshot, replayIds);

    expect(rebuilt).toHaveLength(3);
    expect(fromSnapshot).toHaveLength(3);
    // 差异根因：同一份工具结果，快照里是纯文本，重建投影是内容块 JSON 字符串
    expect((fromSnapshot[2] as { content: unknown }).content).toBe(
      '构建日志内容'
    );
    expect((rebuilt[2] as { content: unknown }).content).toBe(
      JSON.stringify([
        { type: 'tool_result', value: '构建日志内容', toolCallId: 'call_read' },
      ])
    );
    expect(canonicalJson(fromSnapshot)).not.toBe(canonicalJson(rebuilt));
  });

  it('快照含循环注入的 system 提示 ⇒ 不相等（必须 miss）', async () => {
    const writeCall: CallSpec = {
      id: 'call_write',
      name: 'file_write',
      arguments: { path: 'fix.ts' },
    };
    const bashCall: CallSpec = {
      id: 'call_bash',
      name: 'bash',
      arguments: { command: 'bun run build' },
    };
    const assistant = {
      ...assistantAwaitingRead,
      metadata: {
        tool_calls: [
          {
            id: 'call_write',
            type: 'function',
            function: { name: 'file_write', arguments: '{"path":"fix.ts"}' },
          },
          {
            id: 'call_bash',
            type: 'function',
            function: {
              name: 'bash',
              arguments: '{"command":"bun run build"}',
            },
          },
        ],
      },
    };
    const session = [
      userMsg,
      assistant,
      persistedToolResult('call_write', '已写入 fix.ts'),
      persistedToolResult('call_bash', '{"status":"awaiting_approval"}'),
    ];
    const replayIds = new Set(['call_bash']);

    const snapshot = await buildSuspensionSnapshot({
      base: [userMsg],
      assistant,
      calls: [writeCall, bashCall],
      results: [
        { call: writeCall, result: successResult(writeCall, '已写入 fix.ts') },
        { call: bashCall, result: pendingApprovalResult(bashCall) },
      ],
    });

    const rebuilt = normalizeResumeApiMessages(
      sessionMessagesToApiMessages(session),
      replayIds
    );
    const fromSnapshot = normalizeResumeApiMessages(snapshot, replayIds);

    // 快照多出「交付提示」system 消息（会话里不存在 ⇒ 重建不可能产出）
    expect(fromSnapshot.some((m) => m.role === 'system')).toBe(true);
    expect(rebuilt.some((m) => m.role === 'system')).toBe(false);
    expect(canonicalJson(fromSnapshot)).not.toBe(canonicalJson(rebuilt));
  });

  it('历史轮次含工具交换 ⇒ 流式构建跨轮裁剪 vs 续跑不裁剪 ⇒ 不相等（必须 miss）', async () => {
    const prevCall: CallSpec = {
      id: 'call_prev',
      name: 'file_read',
      arguments: { path: 'a.ts' },
    };
    const prevAssistant = {
      id: 'm-assistant-prev',
      role: 'assistant',
      content: '先看 a.ts',
      metadata: {
        tool_calls: [
          {
            id: 'call_prev',
            type: 'function',
            function: { name: 'file_read', arguments: '{"path":"a.ts"}' },
          },
        ],
      },
    };
    const prevToolResult = persistedToolResult('call_prev', 'a.ts 内容');
    const userMsg2 = { id: 'm-user-2', role: 'user', content: '现在修构建' };

    const call: CallSpec = {
      id: 'call_read',
      name: 'file_read',
      arguments: { path: 'build.log' },
    };
    const assistant = {
      ...assistantAwaitingRead,
      id: 'm-assistant-2',
      metadata: {
        tool_calls: [
          {
            id: 'call_read',
            type: 'function',
            function: { name: 'file_read', arguments: '{"path":"build.log"}' },
          },
        ],
      },
    };
    const session = [
      userMsg,
      prevAssistant,
      prevToolResult,
      userMsg2,
      assistant,
      persistedToolResult('call_read', '{"status":"awaiting_approval"}'),
    ];
    const replayIds = new Set(['call_read']);

    const snapshot = await buildSuspensionSnapshot({
      base: [userMsg, prevAssistant, prevToolResult, userMsg2],
      assistant,
      calls: [call],
      results: [{ call, result: pendingApprovalResult(call) }],
    });

    const rebuilt = normalizeResumeApiMessages(
      sessionMessagesToApiMessages(session),
      replayIds
    );
    const fromSnapshot = normalizeResumeApiMessages(snapshot, replayIds);

    // 流式构建清掉「最后一条 user 之前」的跨轮工具交换；续跑投影保留它们
    expect(fromSnapshot.some((m) => m.role === 'tool')).toBe(false);
    expect(rebuilt.some((m) => m.role === 'tool')).toBe(true);
    expect(canonicalJson(fromSnapshot)).not.toBe(canonicalJson(rebuilt));
  });
});

describe('takeSuspensionForResume（口径 B 门禁）', () => {
  const FEATURE_ENV = 'FEATURE_APPROVAL_CALL_SUSPEND';

  function saveSnapshot(params: {
    snapshot: Array<Record<string, unknown>>;
    pendingCallIds: string[];
  }): void {
    getSessionSuspensionRegistry().save({
      sessionId: SESSION_ID,
      suspendedAtCallSeq: 7,
      pendingCallIds: params.pendingCallIds,
      apiMessages: params.snapshot as never,
      apiMessagesHash: 'hash-test',
      toolTurnCount: 2,
      createdAt: Date.now(),
    });
  }

  /** 事件收集器（`session/suspension` 的 saved/hit/miss 断言） */
  function collectEvents(): {
    events: Array<{ type: string; data?: Record<string, unknown> }>;
    appendEvent: AppendSuspensionEvent;
  } {
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
    return {
      events,
      appendEvent: async (event) => {
        events.push(event as { type: string; data?: Record<string, unknown> });
        return {};
      },
    };
  }

  beforeEach(() => {
    delete process.env[FEATURE_ENV];
    getSessionSuspensionRegistry().clearAll();
  });

  afterEach(() => {
    getSessionSuspensionRegistry().clearAll();
    delete process.env[FEATURE_ENV];
  });

  it('开关关 ⇒ disabled，且不消费快照、不落事件（零行为）', async () => {
    const { snapshot, replayIds, rebuilt } = await firstCallAwaitingFixture();
    saveSnapshot({ snapshot, pendingCallIds: ['call_read'] });
    const { events, appendEvent } = collectEvents();

    const probe = await takeSuspensionForResume({
      sessionId: SESSION_ID,
      replayIds,
      rebuiltApiMessages: rebuilt,
      appendEvent,
    });

    expect(probe).toEqual({ hit: false, reason: 'disabled' });
    expect(getSessionSuspensionRegistry().peek(SESSION_ID)).toBeDefined();
    expect(events).toHaveLength(0);
  });

  it('快照与重建逐字节相等 ⇒ 命中，输入已归一，并落 hit 事件（含哈希）', async () => {
    process.env[FEATURE_ENV] = 'true';
    const { snapshot, replayIds, rebuilt } = await firstCallAwaitingFixture();
    // 走真实写侧：顺带验证哈希与挂起点 seq 的计算
    saveApprovalSuspensionSnapshot(
      SESSION_ID,
      { messages: snapshot, toolTurnCount: 2 },
      new Map([['call_read', 7]]),
      [
        {
          normalizedToolCall: {
            id: 'call_read',
            name: 'file_read',
            arguments: {},
          },
          result: pendingApprovalResult({
            id: 'call_read',
            name: 'file_read',
            arguments: {},
          }),
        },
      ]
    );
    const saved = getSessionSuspensionRegistry().peek(SESSION_ID);
    expect(saved?.apiMessagesHash).toBeTruthy();
    const { events, appendEvent } = collectEvents();

    const probe = await takeSuspensionForResume({
      sessionId: SESSION_ID,
      replayIds,
      rebuiltApiMessages: rebuilt,
      appendEvent,
    });

    expect(probe.hit).toBe(true);
    if (!probe.hit) throw new Error('unreachable');
    expect(probe.apiMessages).toHaveLength(2);
    expect(probe.apiMessages.some((m) => m.role === 'tool')).toBe(false);
    expect(probe.toolTurnCount).toBe(2);
    expect(probe.suspendedAtCallSeq).toBe(7);

    const hit = events.find((e) => e.data?.['phase'] === 'hit');
    expect(hit?.type).toBe('session/suspension');
    expect(hit?.data?.['apiMessagesHash']).toBe(saved?.apiMessagesHash);
    expect(hit?.data?.['suspendedAtCallSeq']).toBe(7);
    expect(hit?.data?.['messageCount']).toBe(2);
  });

  it('无快照 ⇒ missing，并落 miss 事件', async () => {
    process.env[FEATURE_ENV] = 'true';
    const { replayIds, rebuilt } = await firstCallAwaitingFixture();
    const { events, appendEvent } = collectEvents();

    const probe = await takeSuspensionForResume({
      sessionId: SESSION_ID,
      replayIds,
      rebuiltApiMessages: rebuilt,
      appendEvent,
    });

    expect(probe).toEqual({ hit: false, reason: 'missing' });
    const miss = events.find((e) => e.data?.['phase'] === 'miss');
    expect(miss?.data?.['missReason']).toBe('missing');
  });

  it('待审批集合不一致 ⇒ pending-mismatch（用户在挂起期间又产生新调用）', async () => {
    process.env[FEATURE_ENV] = 'true';
    const { snapshot, replayIds, rebuilt } = await firstCallAwaitingFixture();
    saveSnapshot({ snapshot, pendingCallIds: ['call_other'] });
    const { events, appendEvent } = collectEvents();

    const probe = await takeSuspensionForResume({
      sessionId: SESSION_ID,
      replayIds,
      rebuiltApiMessages: rebuilt,
      appendEvent,
    });

    expect(probe).toEqual({ hit: false, reason: 'pending-mismatch' });
    const miss = events.find((e) => e.data?.['phase'] === 'miss');
    expect(miss?.data?.['missReason']).toBe('pending-mismatch');
  });

  it('输入形状不同（快照多一条注入提示）⇒ messages-differ', async () => {
    process.env[FEATURE_ENV] = 'true';
    const { snapshot, replayIds, rebuilt } = await firstCallAwaitingFixture();
    saveSnapshot({
      snapshot: [...snapshot, { role: 'system', content: '[交付提示]' }],
      pendingCallIds: ['call_read'],
    });
    const { events, appendEvent } = collectEvents();

    const probe = await takeSuspensionForResume({
      sessionId: SESSION_ID,
      replayIds,
      rebuiltApiMessages: rebuilt,
      appendEvent,
    });

    expect(probe).toEqual({ hit: false, reason: 'messages-differ' });
    const miss = events.find((e) => e.data?.['phase'] === 'miss');
    expect(miss?.data?.['missReason']).toBe('messages-differ');
  });

  it('开关关：写侧仍记挂起点 seq 旁路（turn/end 事件契约与开关无关）', async () => {
    const { snapshot } = await firstCallAwaitingFixture();

    saveApprovalSuspensionSnapshot(
      SESSION_ID,
      { messages: snapshot, toolTurnCount: 2 },
      new Map([['call_read', 11]]),
      [
        {
          normalizedToolCall: {
            id: 'call_read',
            name: 'file_read',
            arguments: {},
          },
          result: pendingApprovalResult({
            id: 'call_read',
            name: 'file_read',
            arguments: {},
          }),
        },
      ]
    );

    expect(getSessionSuspensionRegistry().peek(SESSION_ID)).toBeUndefined();
    expect(getSessionSuspensionRegistry().takeSuspendSeq(SESSION_ID)).toBe(11);
  });

  it('pendingApproval 为 JSON 字符串载荷（续跑/落盘形态）也识别并记挂起点', async () => {
    const { snapshot } = await firstCallAwaitingFixture();
    const call = { id: 'call_str', name: 'bash', arguments: {} };

    const recognized = saveApprovalSuspensionSnapshot(
      SESSION_ID,
      { messages: snapshot, toolTurnCount: 1 },
      new Map([['call_str', 21]]),
      [
        {
          normalizedToolCall: call,
          result: {
            toolCallId: 'call_str',
            toolName: 'bash',
            result: JSON.stringify({
              status: 'awaiting_approval',
              pendingApproval: true,
            }),
          },
        },
      ]
    );

    expect(recognized).toBe(true);
    expect(getSessionSuspensionRegistry().takeSuspendSeq(SESSION_ID)).toBe(21);
  });
});
