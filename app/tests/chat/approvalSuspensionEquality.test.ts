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
import { describe, expect, it } from 'bun:test';

import type { Message } from '@modules/session/types/message.js';
import type { ToolResult } from '@modules/session/types/tool.js';
import { ChatStreamMessageLifecycle } from '../../src/chat/pipeline/streamMessageLifecycle';
import {
  normalizeResumeApiMessages,
  sessionMessagesToApiMessages,
} from '../../src/chat/manager/resumeMessageOrder';

const SESSION_ID = 'session-suspension-equality';

/**
 * 逐字节比较：对象键按字典序重排后 JSON 化。
 *
 * 键的**插入顺序**由各自的构造路径决定（会话投影先 role/content，工具轮先 role/tool_calls），
 * 不承载语义；"逐字节相等"按 JSON 语义归一后比较。
 */
function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(obj)
          .sort()
          .map((k) => [k, normalize(obj[k])])
      );
    }
    return v;
  };
  return JSON.stringify(normalize(value));
}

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

describe('口径 B：快照 vs 现状重建（逐字节相等才允许命中）', () => {
  it('同一轮第一个工具在等审批 ⇒ 两条管线相等（可命中，占位结果两侧都被剔除）', async () => {
    const call: CallSpec = {
      id: 'call_read',
      name: 'file_read',
      arguments: { path: 'build.log' },
    };
    const session = [
      userMsg,
      assistantAwaitingRead,
      persistedToolResult('call_read', '{"status":"awaiting_approval"}'),
    ];
    const replayIds = new Set(['call_read']);

    const snapshot = await buildSuspensionSnapshot({
      base: [userMsg],
      assistant: assistantAwaitingRead,
      calls: [call],
      results: [{ call, result: pendingApprovalResult(call) }],
    });

    const rebuilt = normalizeResumeApiMessages(
      sessionMessagesToApiMessages(session),
      replayIds
    );
    const fromSnapshot = normalizeResumeApiMessages(snapshot, replayIds);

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
