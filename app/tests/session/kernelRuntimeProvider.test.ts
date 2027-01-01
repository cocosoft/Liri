/**
 * 阶段 P3：生产内核运行时懒构造提供器测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  JsonlSessionPersistence,
  kernelSessionDirPath,
} from '@modules/session/kernel/JsonlSessionPersistence';
import { migrateLegacyMessagesToKernel } from '@modules/session/kernel/LegacyMessagesMigration';
import { KernelSessionRuntime } from '@modules/session/kernel/KernelSessionRuntime';
import {
  SessionGateway,
  SessionMessageSnapshotStore,
  SessionStatus,
} from '@modules/session';
import { StorageType } from '@modules/session/storage/UnifiedStorage';
import {
  KERNEL_SESSIONS_DIR_NAME,
  createGatewayKernelFork,
  createGatewayKernelRead,
  createKernelRuntimeProvider,
} from '../../src/chat/manager/kernelRuntimeProvider';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-provider-'));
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

const lines = [
  JSON.stringify({
    id: 'u1',
    role: 'user',
    content: 'hello',
    timestamp: 1700000000001,
  }),
  JSON.stringify({
    id: 'a1',
    role: 'assistant',
    content: 'world',
    timestamp: 1700000000002,
  }),
];

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId: string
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

function setupPaths() {
  const dataDir = newRoot();
  const hash = 'hash-test';
  const kernelRoot = join(dataDir, KERNEL_SESSIONS_DIR_NAME);
  const legacyDirFor = (id: string) => join(dataDir, 'sessions', hash, id);
  return { dataDir, hash, kernelRoot, legacyDirFor };
}

describe('内核运行时生产提供器（P3）', () => {




  test('启动恢复：内核承载会话补工具结果与 turn/end，二次恢复幂等', async () => {
    const { dataDir, hash, kernelRoot } = setupPaths();
        const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-interrupted');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'assistant/tool_call',
      time: 2,
      data: { toolCallId: 't1', name: 'bash', args: { command: 'echo' } },
      schemaVersion: 1,
    });
    await writer.close();

    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const report = await provider.recoverKernelSessions();
    expect(report).toEqual({
      enabled: true,
      scanned: 1,
      recovered: 1,
      failures: 0,
    });

    const reader = await port.openReadOnly('s-interrupted');
    const events: LiriEvent[] = [];
    for await (const event of reader.readAll()) events.push(event);
    expect(events.map((e) => e.type)).toEqual([
      'turn/start',
      'assistant/tool_call',
      'tool/result',
      'turn/end',
    ]);
    expect(events[2].data).toMatchObject({
      callSeq: 2,
      toolCallId: 't1',
      isError: true,
      failureKind: 'tool_error',
    });

    const second = await provider.recoverKernelSessions();
    expect(second).toEqual({
      enabled: true,
      scanned: 1,
      recovered: 0,
      failures: 0,
    });
    await provider.close();
  });

  test('内核读取/搜索应用旧 metadata 删除墓碑与消息编辑覆盖', async () => {
    const { dataDir, hash, kernelRoot, legacyDirFor } =
      setupPaths();
        const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-overlay');
    await writer.append({
      type: 'user/message',
      time: 1,
      data: { content: 'keep me', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'assistant/text',
      time: 2,
      data: { content: 'deleted-secret', messageId: 'a1' },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'assistant/text',
      time: 3,
      data: { content: 'old text', messageId: 'a2' },
      schemaVersion: 1,
    });
    await writer.close();
    mkdirSync(legacyDirFor('s-overlay'), { recursive: true });
    writeFileSync(
      join(legacyDirFor('s-overlay'), 'session.json'),
      JSON.stringify({
        metadata: {
          deletedMessageRanges: [{ startSeq: 2, endSeq: 2 }],
          messageOverrides: { a2: { content: 'edited text' } },
        },
      }),
      'utf-8'
    );

    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const hook = provider.getKernelStreamRead();
    expect(hook).not.toBeNull();
    const messages = await hook!.readSessionMessages('s-overlay');
    expect(messages).not.toBeNull();
    expect(messages!.map((m) => m.id)).toEqual(['u1', 'a2']);
    expect(messages!.find((m) => m.id === 'a2')?.content).toBe('edited text');

    const deletedSearch = await provider.searchKernelMessages('deleted-secret');
    expect(deletedSearch?.results ?? []).toEqual([]);
    const editedSearch = await provider.searchKernelMessages('edited text');
    expect(editedSearch?.results.length ?? 0).toBeGreaterThan(0);

    // 旧 metadata overlay 变化必须使 provider 缓存失效并重新派生
    writeFileSync(
      join(legacyDirFor('s-overlay'), 'session.json'),
      JSON.stringify({
        metadata: {
          deletedMessageRanges: [{ startSeq: 2, endSeq: 2 }],
          messageOverrides: { a2: { content: 'edited again' } },
        },
      }),
      'utf-8'
    );
    const messagesAfterOverlayChange =
      await hook!.readSessionMessages('s-overlay');
    expect(
      messagesAfterOverlayChange?.find((m) => m.id === 'a2')?.content
    ).toBe('edited again');
    await provider.close();
  });



  test('删除持有打开写句柄的内核会话：先释放 pool 句柄再删内核数据', async () => {
    const { dataDir, hash } = setupPaths();
        const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const append = provider.getKernelStreamAppend();
    expect(append).not.toBeNull();
    const appended = await append!(
      's-open-handle',
      ev(0, 'turn/start', { turn: 1 }, 's-open-handle'),
      { isNewSession: true }
    );
    expect(appended.ok).toBe(true);
    // 写句柄仍持有 activeWriters 占用；删除必须先关闭它，否则 JsonlSessionPersistence.delete 失败
    await expect(
      provider.deleteKernelSession('s-open-handle')
    ).resolves.toBeUndefined();
    await expect(
      provider.readEventsForFork('s-open-handle')
    ).resolves.toBeNull();
    await provider.close();
  });

  test('#2895：内核会话软删除进回收站，恢复后事件/快照与策略标记保留', async () => {
    const { dataDir, hash, kernelRoot } = setupPaths();
        const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const append = provider.getKernelStreamAppend();
    expect(append).not.toBeNull();
    const appended = await append!(
      's-trash-keep',
      ev(
        0,
        'user/message',
        { content: 'keep kernel data', messageId: 'u1' },
        's-trash-keep'
      ),
      { isNewSession: true }
    );
    expect(appended.ok).toBe(true);
    const snapshotStore = new SessionMessageSnapshotStore(kernelRoot);
    await snapshotStore.save(
      's-trash-keep',
      {
        formatGeneration: 1,
        lastSeq: 0,
        sizeBytes: 1,
        overlayFingerprint: '',
      },
      [{ id: 'u1', content: 'snapshot' }]
    );
    const sessionDir = kernelSessionDirPath(kernelRoot, 's-trash-keep');
    expect(existsSync(join(sessionDir, '.messages.v1.json'))).toBe(true);
    const gatewayRead = createGatewayKernelRead(provider);
    expect(await gatewayRead!.isKernelSession!('s-trash-keep')).toBe(true);

    await provider.trashKernelSession('s-trash-keep');
    expect(existsSync(sessionDir)).toBe(false);
    const trashRoot = join(kernelRoot, '.trash');
    const trashEntries = readdirSync(trashRoot).filter((name) =>
      name.startsWith(`trash_${encodeURIComponent('s-trash-keep')}_`)
    );
    expect(trashEntries).toHaveLength(1);
    expect(await gatewayRead!.isKernelSession!('s-trash-keep')).toBe(false);

    await expect(provider.restoreKernelSession('s-trash-keep')).resolves.toBe(
      true
    );
    expect(existsSync(sessionDir)).toBe(true);
    expect(existsSync(join(sessionDir, '.messages.v1.json'))).toBe(true);
    expect(await gatewayRead!.isKernelSession!('s-trash-keep')).toBe(true);
    const events = await gatewayRead!.readSessionEvents!('s-trash-keep');
    expect(events?.some((e) => e.type === 'user/message')).toBe(true);
    // 已存在会话再恢复：幂等返回 true
    await expect(provider.restoreKernelSession('s-trash-keep')).resolves.toBe(
      true
    );
    // legacy-only 会话没有内核回收站条目：返回 false 且不报错
    await expect(provider.restoreKernelSession('s-legacy-only')).resolves.toBe(
      false
    );
    await provider.close();
  });

  test('#2895：网关删除/恢复成对移动内核会话，恢复后仍走内核读取', async () => {
    const { dataDir, hash, kernelRoot } = setupPaths();
        const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-gw-trash');
    await writer.append({
      type: 'user/message',
      time: 1,
      data: { content: 'kernel restored content', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.close();
    const basePath = join(dataDir, 'sessions', hash);
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath },
      kernelRead: createGatewayKernelRead(provider) ?? undefined,
    });
    await gateway.createSession({ id: 's-gw-trash', title: 'kernel trash' });
    await gateway.deleteSession('s-gw-trash');
    expect(existsSync(kernelSessionDirPath(kernelRoot, 's-gw-trash'))).toBe(
      false
    );
    const listed = await gateway.listTrashSessions();
    expect(listed.some((item) => item.sessionId === 's-gw-trash')).toBe(true);

    const restored = await gateway.restoreTrashSession('s-gw-trash');
    expect(restored.ok).toBe(true);
    expect(existsSync(kernelSessionDirPath(kernelRoot, 's-gw-trash'))).toBe(
      true
    );
    const messages = await gateway.getMessages('s-gw-trash');
    expect(messages.find((m) => m.id === 'u1')?.content).toBe(
      'kernel restored content'
    );
    await gateway.close();
    await provider.close();
  });





  test('内核目录读取钩子应用 SessionFilter（状态/时间）', async () => {
    const { dataDir, hash } = setupPaths();
        const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const append = provider.getKernelStreamAppend()!;
    const ok = await append(
      's-filter',
      ev(0, 'turn/start', { turn: 1 }, 's-filter'),
      { isNewSession: true }
    );
    expect(ok.ok).toBe(true);
    const ended = await append(
      's-filter',
      ev(0, 'turn/end', { turn: 1, finishReason: 'stop' }, 's-filter')
    );
    expect(ended.ok).toBe(true);
    const read = createGatewayKernelRead(provider)!;
    const all = await read.listSessions?.();
    expect(all?.map((s) => s.id)).toEqual(['s-filter']);
    const archived = await read.listSessions?.({
      status: SessionStatus.ARCHIVED,
    });
    expect(archived).toEqual([]);
    const idle = await read.listSessions?.({
      status: SessionStatus.IDLE,
    });
    expect(idle?.map((s) => s.id)).toEqual(['s-filter']);
    const future = await read.listSessions?.({
      startDate: Date.now() + 60_000,
    });
    expect(future).toEqual([]);
    const past = await read.listSessions?.({
      startDate: 0,
      endDate: Date.now() + 60_000,
    });
    expect(past?.map((s) => s.id)).toEqual(['s-filter']);
    await provider.close();
  });

});





