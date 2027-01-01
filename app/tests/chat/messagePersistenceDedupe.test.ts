// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 重放幂等：已落盘的工具事件不得重复写入（2026-12-05）。
 *
 * 真机证据：`call_00_e4EPDdo1my6rp6ETQcEw1284` 在 events.jsonl 中有两条
 * tool/result（正常失败 + 重放包裹成功）；`filterAlreadyPersistedToolEvents`
 * 以事件日志重建的 id 集合为准做确定性跳过。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LiriEvent } from '@modules/session/types/events';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import type { Message } from '@modules/session/types/message';
import { appendEventCheckedFor } from '../helpers/eventLogAppend';
import {
  ChatMessagePersistence,
  filterAlreadyPersistedToolEvents,
} from '../../src/chat/manager/messagePersistence';

const base = {
  schemaVersion: 1,
  seq: 1,
  time: 1,
  sessionId: 's1',
};

function ev(type: LiriEvent['type'], data: Record<string, unknown>): LiriEvent {
  return { ...base, type, data } as LiriEvent;
}

describe('filterAlreadyPersistedToolEvents', () => {
  it('已落盘的 tool_call / 终态 tool_result 均跳过', () => {
    const events = [
      ev('assistant/tool_call', { toolCallId: 'c1', name: 'bash' }),
      ev('tool/result', { toolCallId: 'c1', result: 'ok' }),
      ev('tool/result', { toolCallId: 'c2', result: 'new' }),
    ];

    const filtered = filterAlreadyPersistedToolEvents(
      events,
      new Set(['c1']),
      new Set(['c1'])
    );

    expect(filtered).toHaveLength(1);
    expect((filtered[0]!.data as { toolCallId?: string }).toolCallId).toBe(
      'c2'
    );
  });

  it('仅 awaiting_approval 占位不算终态：真实结果仍保留', () => {
    const events = [ev('tool/result', { toolCallId: 'c3', result: 'real' })];

    // awaiting 占位不进入 seenTerminalResultIds，因此不会误跳过后续真实结果
    const filtered = filterAlreadyPersistedToolEvents(
      events,
      new Set(),
      new Set()
    );

    expect(filtered).toHaveLength(1);
  });

  it('无 toolCallId 的事件原样保留', () => {
    const events = [ev('assistant/text', { content: 'hi' })];
    expect(
      filterAlreadyPersistedToolEvents(events, new Set(['x']), new Set(['x']))
    ).toHaveLength(1);
  });
});

const dir = mkdtempSync(join(tmpdir(), 'msg-persist-dedupe-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * 集成级：`appendEventsForMessage` 在已有终态结果时不得再写第二条 tool/result。
 * 模拟会话恢复/TAOR 重放——重放消息是新对象，但 toolCallId 已在事件日志里。
 */
describe('appendEventsForMessage：重放幂等（集成）', () => {
  it('同一 toolCallId 已有终态结果 ⇒ 不再追加第二条', async () => {
    const sid = 'sess-dup';
    mkdirSync(join(dir, 'default', sid), { recursive: true });
    const log = new EventLogStorage(sid, 'default', dir);

    await log.append({
      type: 'assistant/tool_call',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId: sid,
      data: { toolCallId: 'call_dup', name: 'bash', args: { command: 'x' } },
    });
    await log.append({
      type: 'tool/result',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId: sid,
      data: {
        toolCallId: 'call_dup',
        callSeq: 1,
        result: '原结果',
        isError: false,
      },
    });

    const toolCallSeqMap = new Map<string, number>();
    const toolResultCallIds = new Set<string>();
    const toolCallNameMap = new Map<string, string>();
    const persistence = new ChatMessagePersistence({
      chatSessions: new Map(),
      sessionGateway: {} as never,
      appendEventChecked: appendEventCheckedFor(log),
      rebuildToolCallSeqMap: async () => {
        for (const e of await log.read()) {
          const d = e.data as {
            toolCallId?: string;
            result?: unknown;
            name?: string;
          };
          if (!d.toolCallId) continue;
          if (e.type === 'assistant/tool_call') {
            toolCallSeqMap.set(d.toolCallId, e.seq);
            if (d.name) toolCallNameMap.set(d.toolCallId, d.name);
          } else if (e.type === 'tool/result') {
            toolResultCallIds.add(d.toolCallId);
          }
        }
      },
      toolCallSeqMap,
      toolResultCallIds,
      toolCallNameMap,
      requestReconcile: () => {},
      pendingPersistPromises: new Set(),
      createAssistantMessage: () => ({}) as never,
      getStreamTailSeq: async () => log.getTailSeq(),
    } as never);

    await persistence.appendEventsForMessage(sid, {
      id: 'msg-tool-dup',
      role: 'tool',
      toolCallId: 'call_dup',
      sessionId: sid,
      content: '新结果（重放）',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as Message);

    const results = (await log.read()).filter(
      (e) =>
        e.type === 'tool/result' &&
        (e.data as { toolCallId?: string }).toolCallId === 'call_dup'
    );
    expect(results).toHaveLength(1);
    expect((results[0]!.data as { result?: string }).result).toBe('原结果');
  });

  it('新 tool/result 事件回填 assistant/tool_call 的工具名', async () => {
    const sid = 'sess-name';
    mkdirSync(join(dir, 'default', sid), { recursive: true });
    const log = new EventLogStorage(sid, 'default', dir);

    // 流式路径已实时写入 tool_call（带 name），TAOR 持久化的 tool 消息 metadata 无 toolName
    await log.append({
      type: 'assistant/tool_call',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId: sid,
      data: {
        toolCallId: 'call_named',
        name: 'glob',
        args: { pattern: '*.ts' },
      },
    });

    const toolCallSeqMap = new Map<string, number>();
    const toolResultCallIds = new Set<string>();
    const toolCallNameMap = new Map<string, string>();
    const persistence = new ChatMessagePersistence({
      chatSessions: new Map(),
      sessionGateway: {} as never,
      appendEventChecked: appendEventCheckedFor(log),
      rebuildToolCallSeqMap: async () => {
        for (const e of await log.read()) {
          const d = e.data as {
            toolCallId?: string;
            result?: unknown;
            name?: string;
          };
          if (!d.toolCallId) continue;
          if (e.type === 'assistant/tool_call') {
            toolCallSeqMap.set(d.toolCallId, e.seq);
            if (d.name) toolCallNameMap.set(d.toolCallId, d.name);
          } else if (e.type === 'tool/result') {
            toolResultCallIds.add(d.toolCallId);
          }
        }
      },
      toolCallSeqMap,
      toolResultCallIds,
      toolCallNameMap,
      requestReconcile: () => {},
      pendingPersistPromises: new Set(),
      createAssistantMessage: () => ({}) as never,
      getStreamTailSeq: async () => log.getTailSeq(),
    } as never);

    await persistence.appendEventsForMessage(sid, {
      id: 'msg-tool-named',
      role: 'tool',
      toolCallId: 'call_named',
      sessionId: sid,
      content: '结果正文',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as Message);

    const result = (await log.read()).find(
      (e) =>
        e.type === 'tool/result' &&
        (e.data as { toolCallId?: string }).toolCallId === 'call_named'
    );
    expect(result).toBeDefined();
    expect((result!.data as { toolName?: string }).toolName).toBe('glob');
  });
});

