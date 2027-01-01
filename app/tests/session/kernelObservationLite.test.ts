/**
 * 轻量 observation（/observation?meta=1）：不解析完整 projection surface，
 * 同时保留 follow/面板需要的 liveTurnSnapshot。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '../helpers/canaryPolicyFixture';
import { snapshotPathForSession } from '@modules/session/kernel/SessionProjectionSnapshot';
import { createKernelRuntimeProvider } from '../../src/chat/manager/kernelRuntimeProvider';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 清理失败不影响断言
    }
  }
});

describe('KernelRuntimeProvider.observeSessionLite', () => {
  test('返回轻量 identity 与 liveTurnSnapshot，不依赖完整快照内容', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kernel-observation-lite-'));
    roots.push(root);
    const kernelRoot = join(root, 'session-kernel');
    const policyPath = join(root, 'session-kernel-canary.json');
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-lite');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'user/message',
      time: 2,
      data: { content: 'lite', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.close();

    const provider = createKernelRuntimeProvider({
      dataDir: root,
      worktreeHash: 'hash',
      registerShutdown: false,
    });
    const full = await provider.observeSession('s-lite');
    expect(full?.observation.eventCount).toBe(2);
    // 破坏完整 surface 快照但保留轻量 meta：lite 路径仍应返回正确 identity
    writeFileSync(
      snapshotPathForSession(kernelRoot, 's-lite'),
      '{broken',
      'utf-8'
    );

    const lite = await provider.observeSessionLite('s-lite');
    expect(lite?.observation).toEqual({
      sessionId: 's-lite',
      generation: full!.observation.generation,
      lastSeq: 2,
      eventCount: 2,
      eventRevision: full!.observation.eventRevision,
    });
    expect(lite?.liveTurnSnapshot?.turnId).toBe(1);
    await provider.close();
  });
});

