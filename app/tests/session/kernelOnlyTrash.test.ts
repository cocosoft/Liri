import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { kernelSessionDirPath } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import { SessionGateway } from '@modules/session';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';
import { computeCanonicalSessionDigest } from '@modules/session/kernel/SessionCanonicalDigest';
import { StorageType } from '@modules/session/storage/UnifiedStorage';
import {
  KERNEL_POLICY_FILE_NAME,
  KERNEL_SESSIONS_DIR_NAME,
  createGatewayKernelRead,
  createKernelRuntimeProvider,
} from '../../src/chat/manager/kernelRuntimeProvider';

const roots: string[] = [];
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

describe('#2917 内核-only 回收站列表与恢复', () => {
  test('kernel-only 会话删除后可见且可恢复，事件/策略保留', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kernel-only-trash-'));
    roots.push(dataDir);
    const hash = 'hash-only';
    const policyPath = join(dataDir, KERNEL_POLICY_FILE_NAME);
    const kernelRoot = join(dataDir, KERNEL_SESSIONS_DIR_NAME);
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const provider = createKernelRuntimeProvider({ dataDir, worktreeHash: hash });
    await expect(
      (async () => {
        const port = new JsonlSessionPersistence(kernelRoot);
        const writer = await port.openForWrite('s-kernel-only');
        await writer.append({
          type: 'user/message',
          time: 1,
          data: { content: 'kernel only content', messageId: 'u1' },
          schemaVersion: 1,
        });
        await writer.close();
      })()
    ).resolves.toBeUndefined();
    await store.markSwitched('s-kernel-only');
    const basePath = join(dataDir, 'sessions', hash);
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath },
      kernelRead: createGatewayKernelRead(provider) ?? undefined,
    });
    const digestOf = (events: readonly unknown[]) => {
      const messages = deriveSessionSurface(events as never).messages;
      return computeCanonicalSessionDigest({
        sessionId: 's-kernel-only',
        generation: 1,
        lastSeq: events.length,
        eventCount: events.length,
        messages: messages as unknown as Array<{ role: string }>,
      }).digest;
    };
    const beforeDeleteEvents = await provider.readSessionEventsForKernel(
      's-kernel-only'
    );
    const beforeDigest = digestOf(beforeDeleteEvents ?? []);
    // 不创建 legacy 目录：验证 kernel-only 路径
    await gateway.deleteSession('s-kernel-only');
    expect(existsSync(kernelSessionDirPath(kernelRoot, 's-kernel-only'))).toBe(false);

    const listed = await gateway.listTrashSessions();
    const entry = listed.find((item) => item.sessionId === 's-kernel-only');
    expect(entry).toBeDefined();
    expect(entry?.trashId.startsWith('trash_')).toBe(true);

    const restored = await gateway.restoreTrashSession(
      's-kernel-only',
      entry?.trashId
    );
    expect(restored.ok).toBe(true);
    expect(existsSync(kernelSessionDirPath(kernelRoot, 's-kernel-only'))).toBe(true);
    expect((await store.load()).switched).toContain('s-kernel-only');
    const afterRestoreEvents = await provider.readSessionEventsForKernel(
      's-kernel-only'
    );
    expect(digestOf(afterRestoreEvents ?? [])).toBe(beforeDigest);
    const messages = await gateway.getMessages('s-kernel-only');
    expect(messages.find((m) => m.id === 'u1')?.content).toBe(
      'kernel only content'
    );
    await gateway.close();
    await provider.close();
  });
});
