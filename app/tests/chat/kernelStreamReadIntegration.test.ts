/**
 * 阶段 P3：ChatEventLogStore 可选内核读取接入测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { ChatEventLogStore } from '../../src/chat/manager/eventLogStore';
import type { ChatEventLogStoreDeps } from '../../src/chat/manager/eventLogStore';
import {
  KERNEL_POLICY_FILE_NAME,
  KERNEL_SESSIONS_DIR_NAME,
  createGatewayKernelRead,
  createKernelRuntimeProvider,
} from '../../src/chat/manager/kernelRuntimeProvider';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-read-int-'));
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

function makeDeps(
  readHook: ChatEventLogStoreDeps['getKernelStreamRead'],
  currentSessionId: string | null = null
) {
  const seqMap = new Map<string, number>();
  const rebuilt = new Set<string>();
  const resultCallIds = new Set<string>();
  const nameMap = new Map<string, string>();
  const deps: ChatEventLogStoreDeps = {
    getCurrentSessionId: () => currentSessionId,
    isCodeContext: () => false,
    getToolCallSeqMap: () => seqMap,
    getToolCallSeqMapRebuilt: () => rebuilt,
    getToolResultCallIds: () => resultCallIds,
    getToolCallNameMap: () => nameMap,
    ...(readHook ? { getKernelStreamRead: readHook } : {}),
  };
  return { deps, seqMap, rebuilt, resultCallIds, nameMap };
}

async function seedKernelSession(root: string, sessionId: string) {
  const dataDir = join(root, 'data');
  const hash = 'hash-read';
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, KERNEL_POLICY_FILE_NAME),
    JSON.stringify({ mode: 'all', allowlist: [], disableList: [] }),
    'utf-8'
  );
  // 新建会话：无旧日志产物，只有内核事件
  mkdirSync(join(dataDir, 'sessions', hash, sessionId), { recursive: true });
  const port = new JsonlSessionPersistence(
    join(dataDir, KERNEL_SESSIONS_DIR_NAME)
  );
  const handle = await port.openForWrite(sessionId);
  const events = [
    {
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    },
    {
      type: 'user/message',
      time: 2,
      data: { content: 'hello', messageId: 'u1' },
      schemaVersion: 1,
    },
    {
      type: 'assistant/tool_call',
      time: 3,
      data: { toolCallId: 'tc1', name: 'bash', args: {} },
      schemaVersion: 1,
    },
    {
      type: 'tool/result',
      time: 4,
      data: { toolCallId: 'tc1', result: 'ok' },
      schemaVersion: 1,
    },
    {
      type: 'session/summary',
      time: 5,
      data: { content: 'summary-text', keywords: ['k1'] },
      schemaVersion: 1,
    },
    {
      type: 'turn/end',
      time: 6,
      data: { turn: 1, finishReason: 'stop' },
      schemaVersion: 1,
    },
  ];
  for (const e of events) await handle.append(e as never);
  await handle.close();
  const provider = createKernelRuntimeProvider({
    dataDir,
    worktreeHash: hash,
  });
  return { dataDir, hash, provider };
}

describe('ChatEventLogStore 新内核读取接入（P3）', () => {
  test('tailSeq/maxTurn/摘要/工具映射从内核事件读取', async () => {
    const root = newRoot();
    const sessionId = 's-kernel';
    const { provider } = await seedKernelSession(root, sessionId);
    const maps = makeDeps(() => provider.getKernelStreamRead());
    const store = new ChatEventLogStore(maps.deps);

    expect(await store.getStreamTailSeq(sessionId)).toBe(6);
    expect(await store.getStreamMaxTurn(sessionId)).toBe(1);
    const summaries = await store.getSessionSummaries(sessionId);
    expect(summaries.length).toBe(1);
    expect(summaries[0].content).toBe('summary-text');

    await store.rebuildToolCallSeqMap(sessionId);
    expect(maps.seqMap.get('tc1')).toBe(3);
    expect(maps.nameMap.get('tc1')).toBe('bash');
    expect(maps.resultCallIds.has('tc1')).toBe(true);
    expect(maps.rebuilt.has(sessionId)).toBe(true);

    const hook = provider.getKernelStreamRead();
    expect(hook).not.toBeNull();
    const derivedMessages = await hook!.readSessionMessages(sessionId);
    expect(
      derivedMessages?.some((m) => m.id === 'u1' && m.content === 'hello')
    ).toBe(true);

    const gatewayRead = createGatewayKernelRead(provider);
    expect(gatewayRead).not.toBeNull();
    const allMessages = await gatewayRead!.getMessages!(sessionId);
    expect(allMessages?.some((m) => m.id === 'u1')).toBe(true);
    const firstPage = await gatewayRead!.getMessages!(sessionId, {
      limit: 1,
      offset: 0,
    });
    expect(firstPage?.length).toBe(1);
    const sessions = await gatewayRead!.listSessions!();
    expect(sessions?.map((s) => s.id)).toEqual([sessionId]);
    expect(sessions?.[0].metadata.messageCount).toBe(1);
    const liteSessions = await gatewayRead!.listLiteSessions!();
    expect(liteSessions?.map((s) => s.id)).toEqual([sessionId]);
    expect(liteSessions?.[0].updatedAt).toBe(
      new Date(sessions![0].lastActivityAt).toISOString()
    );
    const searched = await gatewayRead!.searchSessions!('hello');
    expect(searched?.map((s) => s.id)).toEqual([sessionId]);
    const noMatch = await gatewayRead!.searchSessions!('definitely-absent');
    expect(noMatch).toEqual([]);
    const messageHits = await gatewayRead!.searchMessagesFTS!('hello');
    expect(messageHits?.results.length).toBe(1);
    expect(messageHits?.results[0].document.metadata).toMatchObject({
      messageId: 'u1',
      sessionId,
    });
    const scopedMiss = await gatewayRead!.searchMessagesFTS!('hello', {
      sessionId: 'other-session',
    });
    expect(scopedMiss?.results).toEqual([]);

    // sessionLookup 走内核事件，保持 seq 区间/条数窗口与格式化口径
    const lookupMaps = makeDeps(
      () => provider.getKernelStreamRead(),
      sessionId
    );
    const lookupStore = new ChatEventLogStore(lookupMaps.deps);
    const page = await lookupStore.sessionLookup({
      sessionId,
      fromSeq: 2,
      limit: 1,
    });
    expect(page.ok).toBe(true);
    expect(page.content).toContain('用户: hello');
    const all = await lookupStore.sessionLookup({
      sessionId,
      limit: 20,
    });
    expect(all.ok).toBe(true);
    expect(all.content).toContain('工具调用: bash');
    expect(all.content).toContain('工具结果: ok');
    expect(all.content).toContain('[会话摘要] summary-text');
    const cross = await lookupStore.sessionLookup({
      sessionId: 'other-session',
      limit: 5,
    });
    expect(cross.ok).toBe(false);
    await provider.close();
  });

  test('无内核会话 ⇒ 读取回退旧链（不存在时 tailSeq=0）', async () => {
    const root = newRoot();
    const { provider } = await seedKernelSession(root, 's-kernel');
    const maps = makeDeps(() => provider.getKernelStreamRead());
    const store = new ChatEventLogStore(maps.deps);
    expect(await store.getStreamTailSeq('s-absent')).toBe(0);
    expect(await store.getStreamMaxTurn('s-absent')).toBe(0);
    expect(await store.getSessionSummaries('s-absent')).toEqual([]);
    await provider.close();
  });
});
