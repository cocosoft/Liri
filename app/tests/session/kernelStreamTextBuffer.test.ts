/**
 * 内核承载会话的流式正文缓冲：chunk 聚合 flush 必须写入内核事件日志，
 * 不写旧 events.jsonl；后续非正文事件写入前先 flush 保持事件顺序；
 * 最终消息落盘按内核流式正文事实跳过重复完整正文。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ChatEventLogStore } from '../../src/chat/manager/eventLogStore';
import {
  KERNEL_POLICY_FILE_NAME,
  KERNEL_SESSIONS_DIR_NAME,
  createKernelRuntimeProvider,
  type KernelRuntimeProvider,
} from '../../src/chat/manager/kernelRuntimeProvider';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import type { LiriEvent } from '@modules/session/types/events';
import type { ChatEventLogStoreDeps } from '../../src/chat/manager/eventLogStore';
import { ChatMessagePersistence } from '../../src/chat/manager/messagePersistence';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-text-buffer-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId = 's-buf'
): LiriEvent {
  return {
    type,
    seq,
    time: 1700000000000 + seq,
    sessionId,
    data,
    schemaVersion: 1,
  } as LiriEvent;
}

function makeLogDeps(provider: KernelRuntimeProvider): ChatEventLogStoreDeps {
  const seqMap = new Map<string, number>();
  const rebuilt = new Set<string>();
  const resultCallIds = new Set<string>();
  const nameMap = new Map<string, string>();
  return {
    getCurrentSessionId: () => 's-buf',
    isCodeContext: () => false,
    getToolCallSeqMap: () => seqMap,
    getToolCallSeqMapRebuilt: () => rebuilt,
    getToolResultCallIds: () => resultCallIds,
    getToolCallNameMap: () => nameMap,
    getKernelStreamAppend: () => provider.getKernelStreamAppend(),
    getKernelStreamRead: () => provider.getKernelStreamRead(),
  };
}

describe('内核流式正文缓冲（W5）', () => {
  test('chunk 缓冲 flush 写入内核 text-batch；旧 events.jsonl 不生成；顺序与事实判定正确', async () => {
    const root = newRoot();
    const dataDir = join(root, 'data');
    const hash = 'hash-text';
    const policyPath = join(dataDir, KERNEL_POLICY_FILE_NAME);
    const kernelRoot = join(dataDir, KERNEL_SESSIONS_DIR_NAME);
    void mkdirSync(dataDir, { recursive: true });
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const logStore = new ChatEventLogStore(makeLogDeps(provider));
    const append = await logStore.appendStreamEvent(
      's-buf',
      ev(0, 'turn/start', { turn: 1 }, 's-buf'),
      { isNewSession: true }
    );
    expect(append.ok).toBe(true);
    expect(
      (
        await logStore.appendStreamEvent(
          's-buf',
          ev(0, 'user/message', { content: 'hi', messageId: 'u1' }, 's-buf')
        )
      ).ok
    ).toBe(true);
    await logStore.bufferStreamTextChunk('s-buf', 'a1', 'hello ');
    await logStore.bufferStreamTextChunk('s-buf', 'a1', 'world');
    expect(logStore.hasStreamedTextForMessage('s-buf', 'a1')).toBe(true);
    expect(await logStore.isKernelSession('s-buf')).toBe(true);
    // 读前自动 flush 内核正文缓冲（Read-Your-Writes）
    const midBatch = await logStore.readSessionEvents('s-buf', {
      types: ['assistant/text-batch'],
    });
    expect(midBatch).toHaveLength(1);
    expect((midBatch[0].data as { content?: string }).content).toBe(
      'hello world'
    );
    // 非正文事件写入前自动 flush 正文缓冲，保持顺序
    await logStore.bufferStreamTextChunk('s-buf', 'a1', ' more');
    const status = await logStore.appendStreamEvent(
      's-buf',
      ev(0, 'assistant/status', { type: 'info', message: 'after' }, 's-buf')
    );
    expect(status.ok).toBe(true);
    // 退出路径统一 flush 所有待落盘内核正文缓冲
    await logStore.bufferStreamTextChunk('s-buf', 'a2', 'tail');
    expect(await logStore.flushAllPendingEventBuffers()).toBeGreaterThanOrEqual(
      1
    );
    const read = provider.getKernelStreamRead();
    const events = (await read!.readSessionEvents('s-buf')) ?? [];
    const types = events.map((e) => e.type);
    expect(types).toContain('assistant/text-batch');
    expect(types.indexOf('assistant/text-batch')).toBeLessThan(
      types.indexOf('assistant/status')
    );
    const batches = events.filter((e) => e.type === 'assistant/text-batch');
    expect(
      batches.map((e) => (e.data as { content?: string }).content)
    ).toEqual(['hello world', ' more', 'tail']);
    expect((batches[0]?.data as { messageId?: string }).messageId).toBe('a1');
    expect((batches[2]?.data as { messageId?: string }).messageId).toBe('a2');
    expect(
      existsSync(join(dataDir, 'sessions', hash, 's-buf', 'events.jsonl'))
    ).toBe(false);
    await provider.close();
  });

  test('内核会话消息落盘跳过旧 messages→events 迁移（不检查/写旧日志）', async () => {
    const events: LiriEvent[] = [];
    let legacyExistsChecked = false;
    const eventLog = {
      exists: () => {
        legacyExistsChecked = true;
        return false;
      },
    } as never;
    const deps = {
      chatSessions: new Map(),
      sessionGateway: {} as never,
      getOrCreateEventLog: () => eventLog,
      isKernelSession: async () => true,
      appendEventChecked: async (sessionId: string, event: LiriEvent) => {
        events.push({ ...event, seq: events.length + 1, sessionId });
        return { ok: true, tailSeq: events.length };
      },
      rebuildToolCallSeqMap: async () => {},
      toolCallSeqMap: new Map(),
      toolResultCallIds: new Set(),
      toolCallNameMap: new Map(),
      requestReconcile: () => {},
      pendingPersistPromises: new Set(),
      createAssistantMessage: () => ({}) as never,
      getStreamTailSeq: async () => events.length,
      isStreaming: () => false,
    } as never;
    const persistence = new ChatMessagePersistence(deps);
    await persistence.appendEventsForMessage('s-k', {
      id: 'u1',
      role: 'user',
      content: 'hello kernel',
      createdAt: new Date(1),
      updatedAt: new Date(1),
    } as never);
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((e) => e.type === 'user/message')).toBe(true);
    expect(legacyExistsChecked).toBe(false);
  });
});
