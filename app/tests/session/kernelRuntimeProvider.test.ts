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
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import {
  SessionGateway,
  SessionMessageSnapshotStore,
  SessionStatus,
} from '@modules/session';
import { StorageType } from '@modules/session/storage/UnifiedStorage';
import {
  KERNEL_POLICY_FILE_NAME,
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
  const policyPath = join(dataDir, KERNEL_POLICY_FILE_NAME);
  const kernelRoot = join(dataDir, KERNEL_SESSIONS_DIR_NAME);
  const legacyDirFor = (id: string) => join(dataDir, 'sessions', hash, id);
  return { dataDir, hash, policyPath, kernelRoot, legacyDirFor };
}

describe('内核运行时生产提供器（P3）', () => {
  test.skip('默认关闭：无策略文件返回 null；有策略文件才启用', () => {
    const { dataDir, hash, policyPath } = setupPaths();
    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    expect(provider.getKernelStreamAppend()).toBeNull();

    writeFileSync(
      policyPath,
      JSON.stringify({ mode: 'all', allowlist: [], disableList: [] }),
      'utf-8'
    );
    const enabled = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    expect(enabled.getKernelStreamAppend()).not.toBeNull();
    // 同一上下文缓存复用同一 appender
    expect(enabled.getKernelStreamAppend()).toBe(
      enabled.getKernelStreamAppend()
    );
  });

  test.skip('动态启用/停用：同一 provider 在策略文件创建后生效，删除后停用，重建后恢复', async () => {
    const { dataDir, hash, policyPath } = setupPaths();
    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    expect(provider.getKernelStreamAppend()).toBeNull();
    writeFileSync(
      policyPath,
      JSON.stringify({ mode: 'all', allowlist: [], disableList: [] }),
      'utf-8'
    );
    const first = provider.getKernelStreamAppend();
    expect(first).not.toBeNull();
    rmSync(policyPath, { force: true });
    expect(provider.getKernelStreamAppend()).toBeNull();
    expect(provider.getKernelStreamRead()).toBeNull();
    writeFileSync(
      policyPath,
      JSON.stringify({ mode: 'all', allowlist: [], disableList: [] }),
      'utf-8'
    );
    const second = provider.getKernelStreamAppend();
    expect(second).not.toBeNull();
    expect(second).toBe(first);
    await provider.close();
  });

  test.skip('网关内核适配器随策略文件动态启停；策略缺失时删除仍清理内核数据', async () => {
    const { dataDir, hash, policyPath, kernelRoot } = setupPaths();
    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const gatewayRead = createGatewayKernelRead(provider);
    expect(gatewayRead).not.toBeNull();
    expect(await gatewayRead!.getMessages!('s-dyn')).toBeNull();

    writeFileSync(
      policyPath,
      JSON.stringify({ mode: 'all', allowlist: [], disableList: [] }),
      'utf-8'
    );
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-dyn');
    await writer.append({
      type: 'user/message',
      time: 1,
      data: { content: 'dynamic', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.close();
    const messages = await gatewayRead!.getMessages!('s-dyn');
    expect(messages?.map((m) => m.id)).toEqual(['u1']);

    rmSync(policyPath, { force: true });
    expect(await gatewayRead!.getMessages!('s-dyn')).toBeNull();
    // 策略文件缺失也要删除内核数据
    await provider.deleteKernelSession('s-dyn');
    expect(await port.list()).toEqual([]);
    await provider.close();
  });

  test.skip('已迁移会话在策略允许时可经提供器写入内核；未迁移 fail-closed', async () => {
    const { dataDir, hash, policyPath, kernelRoot, legacyDirFor } =
      setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s-ok', 's-unmigrated'],
    });
    // s-ok：有旧投影且已迁移
    mkdirSync(legacyDirFor('s-ok'), { recursive: true });
    const legacyFile = join(legacyDirFor('s-ok'), 'messages.jsonl');
    writeFileSync(legacyFile, `${lines.join('\n')}\n`, 'utf-8');
    const basePort = new JsonlSessionPersistence(kernelRoot);
    await migrateLegacyMessagesToKernel({
      legacyFilePath: legacyFile,
      sessionId: 's-ok',
      port: basePort,
    });
    // s-unmigrated：旧投影存在但内核没有事件
    mkdirSync(legacyDirFor('s-unmigrated'), { recursive: true });
    writeFileSync(
      join(legacyDirFor('s-unmigrated'), 'messages.jsonl'),
      `${lines.join('\n')}\n`,
      'utf-8'
    );

    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const append = provider.getKernelStreamAppend();
    expect(append).not.toBeNull();

    const okResult = await append!(
      's-ok',
      ev(
        0,
        'assistant/text',
        { content: 'kernel added', messageId: 'a2' },
        's-ok'
      )
    );
    expect(okResult.ok).toBe(true);
    const runtime = new KernelSessionRuntime({
      port: basePort,
      store,
      legacyFilePathForSession: (id) =>
        join(legacyDirFor(id), 'messages.jsonl'),
    });
    const events = await runtime.readAllEvents('s-ok');
    expect(
      events.some((e) => {
        if (e.type !== 'assistant/text') return false;
        return (e.data as { messageId?: string }).messageId === 'a2';
      })
    ).toBe(true);
    await runtime.close();

    const unmigrated = await append!(
      's-unmigrated',
      ev(0, 'turn/start', { turn: 1 }, 's-unmigrated')
    );
    expect(unmigrated.ok).toBe(false);
    expect(unmigrated.reason).toBe('FACT_SOURCE_LEGACY');

    await provider.close();
  });

  test('启动恢复：内核承载会话补工具结果与 turn/end，二次恢复幂等', async () => {
    const { dataDir, hash, policyPath, kernelRoot } = setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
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
    const { dataDir, hash, policyPath, kernelRoot, legacyDirFor } =
      setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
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

  test.skip('内核 fork 提供器：前缀复制、子会话 switched 标记、回滚清理', async () => {
    const { dataDir, hash, policyPath, kernelRoot } = setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-fork-source');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'user/message',
      time: 2,
      data: { content: 'hi', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'turn/end',
      time: 3,
      data: { turn: 1, finishReason: 'stop' },
      schemaVersion: 1,
    });
    await writer.close();

    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const fork = createGatewayKernelFork(provider);
    expect(fork).not.toBeNull();
    expect(await fork!.isKernelSession('s-fork-source')).toBe(true);
    const sourceEvents = await fork!.readEvents('s-fork-source');
    expect(sourceEvents?.length).toBe(3);

    const seeded = await fork!.seedFork({
      sourceId: 's-fork-source',
      childId: 's-fork-child',
      events: sourceEvents!,
    });
    expect(seeded).toEqual({ ok: true, copied: 3 });
    const policy = await store.load();
    expect(policy.switched).toContain('s-fork-child');
    const childEvents = await fork!.readEvents('s-fork-child');
    expect(childEvents?.map((e) => e.sessionId)).toEqual([
      's-fork-child',
      's-fork-child',
      's-fork-child',
    ]);

    await fork!.deleteFork('s-fork-child');
    const afterDelete = await store.load();
    expect(afterDelete.switched).not.toContain('s-fork-child');
    await expect(port.openReadOnly('s-fork-child')).rejects.toThrow();
    await provider.close();
  });

  test.skip('内核删除提供器：删除内核数据并清理策略标记，重复删除幂等', async () => {
    const { dataDir, hash, policyPath, kernelRoot } = setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-del');
    await writer.append({
      type: 'user/message',
      time: 1,
      data: { content: 'bye', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.close();
    await store.markSwitched('s-del');
    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const read = new KernelSessionRuntime({
      port,
      store,
      legacyFilePathForSession: (id) => join(dataDir, 'legacy', id),
    });
    expect((await read.readAllEvents('s-del')).length).toBe(1);
    await read.close();

    await provider.deleteKernelSession('s-del');
    const policy = await store.load();
    expect(policy.switched).not.toContain('s-del');
    await expect(port.openReadOnly('s-del')).rejects.toThrow();
    // 幂等：再次删除不抛错
    await expect(
      provider.deleteKernelSession('s-deleted-again')
    ).resolves.toBeUndefined();
    await provider.close();
  });

  test('删除持有打开写句柄的内核会话：先释放 pool 句柄再删内核数据', async () => {
    const { dataDir, hash, policyPath } = setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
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
    const { dataDir, hash, policyPath, kernelRoot } = setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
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
    await store.markSwitched('s-trash-keep');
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
    // 软删除必须保留 switched/allowlist 等策略标记，避免恢复后静默退化 legacy
    expect((await store.load()).switched).toContain('s-trash-keep');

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
    const { dataDir, hash, policyPath, kernelRoot } = setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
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
    await store.markSwitched('s-gw-trash');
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
    expect((await store.load()).switched).toContain('s-gw-trash');
    const messages = await gateway.getMessages('s-gw-trash');
    expect(messages.find((m) => m.id === 'u1')?.content).toBe(
      'kernel restored content'
    );
    await gateway.close();
    await provider.close();
  });

  test.skip('旧存储缺失时网关 getSession 回退内核投影元数据（回退会话不返回）', async () => {
    const { dataDir, hash, policyPath, kernelRoot } = setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-meta-only');
    await writer.append({
      type: 'session/title',
      time: 1,
      data: { title: 'Kernel Title', source: 'manual' },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'user/message',
      time: 2,
      data: { content: 'hello', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.close();
    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const gatewayRead = createGatewayKernelRead(provider);
    const session = await gatewayRead!.getSession!('s-meta-only');
    expect(session?.id).toBe('s-meta-only');
    expect(session?.title).toBe('Kernel Title');
    expect(session?.metadata?.messageCount).toBe(1);
    // 事件追加后单会话缓存必须失效并返回最新标题
    const writer2 = await port.openForWrite('s-meta-only');
    await writer2.append({
      type: 'session/title',
      time: 3,
      data: { title: 'Kernel Title Updated', source: 'manual' },
      schemaVersion: 1,
    });
    await writer2.close();
    const updated = await gatewayRead!.getSession!('s-meta-only');
    expect(updated?.title).toBe('Kernel Title Updated');
    await store.disableSession('s-meta-only');
    expect(await gatewayRead!.getSession!('s-meta-only')).toBeNull();
    await provider.close();
  });

  test.skip('已回退（disableList）会话不再出现在内核目录与内核搜索', async () => {
    const { dataDir, hash, policyPath, kernelRoot, legacyDirFor } =
      setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    mkdirSync(legacyDirFor('s-rolled'), { recursive: true });
    const legacyFile = join(legacyDirFor('s-rolled'), 'messages.jsonl');
    writeFileSync(legacyFile, `${lines.join('\n')}\n`, 'utf-8');
    const basePort = new JsonlSessionPersistence(kernelRoot);
    await migrateLegacyMessagesToKernel({
      legacyFilePath: legacyFile,
      sessionId: 's-rolled',
      port: basePort,
    });
    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const append = provider.getKernelStreamAppend();
    await append!(
      's-rolled',
      ev(
        0,
        'assistant/text',
        { content: 'rolled kernel mark', messageId: 'a2' },
        's-rolled'
      ),
      { isNewSession: true }
    );
    expect((await provider.getKernelSessionList())?.map((s) => s.id)).toContain(
      's-rolled'
    );
    await store.disableSession('s-rolled');
    expect(
      (await provider.getKernelSessionList())?.map((s) => s.id) ?? []
    ).not.toContain('s-rolled');
    expect(await provider.searchKernelSessions('rolled kernel mark')).toEqual(
      []
    );
    expect(
      (await provider.searchKernelMessages('rolled kernel mark'))?.results ?? []
    ).toEqual([]);
    await provider.close();
  });

  test.skip('disableList 对内核-only 会话同样生效：isKernelSession/readSessionMessages 回退', async () => {
    const { dataDir, hash, policyPath, kernelRoot } = setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-only-disabled');
    await writer.append({
      type: 'user/message',
      time: 1,
      data: { content: 'kernel only', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.close();
    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    expect(await provider.isKernelSession('s-only-disabled')).toBe(true);
    expect(
      (
        await provider
          .getKernelStreamRead()!
          .readSessionMessages('s-only-disabled')
      )?.length
    ).toBe(1);
    await store.disableSession('s-only-disabled');
    expect(await provider.isKernelSession('s-only-disabled')).toBe(false);
    expect(
      await provider
        .getKernelStreamRead()!
        .readSessionMessages('s-only-disabled')
    ).toBeNull();
    await provider.close();
  });

  test.skip('new-sessions 模式：无旧资产的新会话首次写入即路由内核', async () => {
    const { dataDir, hash, policyPath, kernelRoot } = setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'new-sessions',
    });
    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const append = provider.getKernelStreamAppend();
    expect(append).not.toBeNull();
    const result = await append!(
      's-brand-new',
      ev(0, 'turn/start', { turn: 1 }, 's-brand-new')
    );
    expect(result.ok).toBe(true);
    const policy = await store.load();
    expect(policy.switched).toContain('s-brand-new');
    const events = await provider.readEventsForFork('s-brand-new');
    expect(events?.map((e) => e.type)).toEqual(['turn/start']);
    expect(
      existsSync(join(dataDir, 'sessions', hash, 's-brand-new', 'events.jsonl'))
    ).toBe(false);
    void kernelRoot;
    await provider.close();
  });

  test('内核目录读取钩子应用 SessionFilter（状态/时间）', async () => {
    const { dataDir, hash, policyPath } = setupPaths();
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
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

  test.skip('启动恢复：无策略文件 disabled；旧事实源会话不恢复', async () => {
    const { dataDir, hash, policyPath, kernelRoot, legacyDirFor } =
      setupPaths();
    const disabled = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    expect(await disabled.recoverKernelSessions()).toEqual({
      enabled: false,
      scanned: 0,
      recovered: 0,
      failures: 0,
    });

    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: [],
    });
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-legacy-owned');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.close();
    mkdirSync(legacyDirFor('s-legacy-owned'), { recursive: true });
    writeFileSync(
      join(legacyDirFor('s-legacy-owned'), 'messages.jsonl'),
      `${lines.join('\n')}\n`,
      'utf-8'
    );

    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const report = await provider.recoverKernelSessions();
    expect(report.enabled).toBe(true);
    expect(report.scanned).toBe(1);
    expect(report.recovered).toBe(0);

    const reader = await port.openReadOnly('s-legacy-owned');
    const events: LiriEvent[] = [];
    for await (const event of reader.readAll()) events.push(event);
    expect(events.map((e) => e.type)).toEqual(['turn/start']);
    await provider.close();
  });
});

