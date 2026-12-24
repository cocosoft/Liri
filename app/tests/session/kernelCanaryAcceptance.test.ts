/**
 * 阶段 P3：canary 全链路验收测试。
 *
 * 覆盖：预检 → 批量迁移（v0 messages + v1 events）→ 策略启用 → 影子扫描
 * → 内核写入 → 网关读消息/列表/轻量列表/会话搜索/消息 FTS → 重启后仍可读
 * → 回退导出 → 影子重新一致。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import {
  SESSION_KERNEL_COMMAND,
  runSessionKernelMaintenance,
} from '@modules/session/kernel/SessionKernelMaintenance';
import { scanLegacySessionsDirectoryShadow } from '@modules/session/kernel/SessionShadowScanner';
import { scanSessionShadow } from '@modules/session/kernel/SessionShadowScanner';
import { SessionGateway } from '@modules/session/SessionGateway';
import { StorageType } from '@modules/session/storage/UnifiedStorage';
import { ChatEventLogStore } from '../../src/chat/manager/eventLogStore';
import type { ChatEventLogStoreDeps } from '../../src/chat/manager/eventLogStore';
import {
  KERNEL_POLICY_FILE_NAME,
  KERNEL_SESSIONS_DIR_NAME,
  createGatewayKernelRead,
  createKernelRuntimeProvider,
} from '../../src/chat/manager/kernelRuntimeProvider';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-accept-'));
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

const v0Messages = [
  JSON.stringify({
    id: 'u1',
    role: 'user',
    content: 'legacy-v0 hello',
    timestamp: 1700000000001,
  }),
  JSON.stringify({
    id: 'a1',
    role: 'assistant',
    content: 'world',
    timestamp: 1700000000002,
  }),
];

const v1Events = [
  {
    type: 'turn/start',
    seq: 1,
    time: 1700000001001,
    sessionId: 's-v1',
    schemaVersion: 1,
    data: { turn: 1 },
  },
  {
    type: 'user/message',
    seq: 2,
    time: 1700000001002,
    sessionId: 's-v1',
    schemaVersion: 1,
    data: { content: 'legacy-v1 hello', messageId: 'u1' },
  },
  {
    type: 'assistant/text',
    seq: 3,
    time: 1700000001003,
    sessionId: 's-v1',
    schemaVersion: 1,
    data: { content: 'world', messageId: 'a1' },
  },
  {
    type: 'turn/end',
    seq: 4,
    time: 1700000001004,
    sessionId: 's-v1',
    schemaVersion: 1,
    data: { turn: 1, finishReason: 'stop' },
  },
];

function ev(
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId: string,
  time: number
): LiriEvent {
  return {
    type,
    seq: 0,
    time,
    sessionId,
    data,
    schemaVersion: 1,
  } as LiriEvent;
}

function makeLogDeps(
  provider: ReturnType<typeof createKernelRuntimeProvider>,
  currentSessionId: string
): ChatEventLogStoreDeps {
  const seqMap = new Map<string, number>();
  const rebuilt = new Set<string>();
  const resultCallIds = new Set<string>();
  const nameMap = new Map<string, string>();
  return {
    getCurrentSessionId: () => currentSessionId,
    isCodeContext: () => false,
    getToolCallSeqMap: () => seqMap,
    getToolCallSeqMapRebuilt: () => rebuilt,
    getToolResultCallIds: () => resultCallIds,
    getToolCallNameMap: () => nameMap,
    getKernelStreamAppend: () => provider.getKernelStreamAppend(),
    getKernelStreamRead: () => provider.getKernelStreamRead(),
  };
}

describe('canary 全链路验收（P3）', () => {
  test('预检→迁移→开关→读写/搜索→重启→回退一致', async () => {
    const root = newRoot();
    const dataDir = join(root, 'data');
    const hash = 'hash-accept';
    const legacyDir = join(dataDir, 'sessions', hash);
    const policyPath = join(dataDir, KERNEL_POLICY_FILE_NAME);
    const kernelDir = join(dataDir, KERNEL_SESSIONS_DIR_NAME);

    const v0Dir = join(legacyDir, 's-v0');
    mkdirSync(v0Dir, { recursive: true });
    writeFileSync(
      join(v0Dir, 'messages.jsonl'),
      `${v0Messages.join('\n')}\n`,
      'utf-8'
    );
    const v1Dir = join(legacyDir, 's-v1');
    mkdirSync(v1Dir, { recursive: true });
    writeFileSync(
      join(v1Dir, 'events.jsonl'),
      `${v1Events.map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf-8'
    );

    const initial = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.preflight,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
    });
    expect(initial.command).toBe('preflight');
    if (initial.command === 'preflight') {
      expect(initial.preflight.needsMigration).toBe(2);
      expect(initial.preflight.canSwitch).toBe(0);
    }

    const migrated = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.migrate,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      execute: true,
    });
    if (migrated.command === 'migrate') {
      expect(migrated.migration.migrated).toBe(2);
    }

    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s-v0', 's-v1'],
    });

    const ready = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.preflight,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
    });
    if (ready.command === 'preflight') {
      expect(ready.preflight.canSwitch).toBe(2);
    }
    const shadowDir = await scanLegacySessionsDirectoryShadow({
      legacySessionsDir: legacyDir,
      port: new JsonlSessionPersistence(kernelDir),
    });
    expect(shadowDir.okCount).toBe(2);

    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const logStore = new ChatEventLogStore(makeLogDeps(provider, 's-v0'));
    const r1 = await logStore.appendStreamEvent(
      's-v0',
      ev(
        'assistant/text',
        { content: 'kernel-added', messageId: 'a2' },
        's-v0',
        1700000002001
      )
    );
    expect(r1.ok).toBe(true);
    expect(r1.tailSeq).toBeGreaterThanOrEqual(3);

    // 旧投影未更新 ⇒ 影子失配，但 switched 已持久化，后续写入不回退
    const r2 = await logStore.appendStreamEvent(
      's-v0',
      ev(
        'assistant/text',
        { content: 'second-write', messageId: 'a3' },
        's-v0',
        1700000002002
      )
    );
    expect(r2.ok).toBe(true);
    const policyAfterWrite = await store.load();
    expect(policyAfterWrite.switched).toContain('s-v0');
    expect(policyAfterWrite.disableList).toEqual([]);

    const gatewayRead = createGatewayKernelRead(provider);
    expect(gatewayRead).not.toBeNull();
    const gw = new SessionGateway({
      storageConfig: {
        type: StorageType.FILESYSTEM,
        basePath: join(root, 'gateway'),
      },
      kernelRead: gatewayRead ?? undefined,
    });
    const messages = await gw.getMessages('s-v0');
    expect(messages.some((m) => m.id === 'a2')).toBe(true);
    expect(messages.some((m) => m.id === 'a3')).toBe(true);
    const listed = await gw.listSessions();
    expect(listed.map((s) => s.id).sort()).toEqual(['s-v0', 's-v1']);
    const lite = await gw.listLiteSessions();
    expect(lite.map((s) => s.id).sort()).toEqual(['s-v0', 's-v1']);
    const sessionHits = await gw.searchSessions('second-write');
    expect(sessionHits.map((s) => s.id)).toEqual(['s-v0']);
    const messageHits = await gw.searchMessagesFTS('kernel-added');
    expect(
      messageHits.some((r) => r.document.metadata?.messageId === 'a2')
    ).toBe(true);

    // 重启：新提供器仍能按持久化 switched 读内核
    await provider.close();
    const provider2 = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const gatewayRead2 = createGatewayKernelRead(provider2);
    const messagesAfterRestart = await gatewayRead2!.getMessages!('s-v0');
    expect(messagesAfterRestart?.some((m) => m.id === 'a3')).toBe(true);
    await provider2.close();

    // 回退：反向导出最新内核事件到旧投影，写 disableList 并摘除 switched
    const rollback = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.rollback,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
      sessionId: 's-v0',
    });
    expect(rollback.command).toBe('rollback');
    const policyAfterRollback = await store.load();
    expect(policyAfterRollback.disableList).toContain('s-v0');
    expect(policyAfterRollback.switched).not.toContain('s-v0');
    const exportedText = await Bun.file(join(v0Dir, 'messages.jsonl')).text();
    expect(exportedText).toContain('kernel-added');
    expect(exportedText).toContain('second-write');

    const shadowAfterRollback = await scanSessionShadow({
      sessionId: 's-v0',
      legacyFilePath: join(v0Dir, 'messages.jsonl'),
      port: new JsonlSessionPersistence(kernelDir),
    });
    expect(shadowAfterRollback.status).toBe('compared');
    expect(shadowAfterRollback.ok).toBe(true);
  });
});
