/**
 * 阶段 P3：生产内核运行时懒构造提供器测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { migrateLegacyMessagesToKernel } from '@modules/session/kernel/LegacyMessagesMigration';
import { KernelSessionRuntime } from '@modules/session/kernel/KernelSessionRuntime';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import {
  KERNEL_POLICY_FILE_NAME,
  KERNEL_SESSIONS_DIR_NAME,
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
  test('默认关闭：无策略文件返回 null；有策略文件才启用', () => {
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

  test('已迁移会话在策略允许时可经提供器写入内核；未迁移 fail-closed', async () => {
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
});
