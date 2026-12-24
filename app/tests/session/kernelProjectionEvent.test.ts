/**
 * 消息读时投影事件化（session/message_projection）测试：
 * - 事件日志内自包含删除墓碑/消息编辑覆盖，派生/读取/搜索无需 metadata 也能生效；
 * - 最新快照覆盖旧快照；
 * - 消息修改入口（updateMessageBlocks）在内核投影提供器注册时追加事件快照。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import { setSessionGatewayKernelProjectionProvider } from '@modules/session/gateway/kernelProjection';
import { MessageMutation } from '@openliri/service/runtime/api/messageMutation';
import {
  createGatewayKernelProjection,
  createKernelRuntimeProvider,
} from '../../src/chat/manager/kernelRuntimeProvider';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-projection-event-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  setSessionGatewayKernelProjectionProvider(null);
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
  sessionId = 's-proj'
): LiriEvent {
  return {
    type,
    seq,
    time: 1700000000000 + seq,
    sessionId,
    schemaVersion: 1,
    data,
  } as LiriEvent;
}

describe('内核消息投影事件化（W4）', () => {
  test('deriveSessionSurface 应用最新 session/message_projection 快照（删除+编辑）', () => {
    const base: LiriEvent[] = [
      ev(1, 'user/message', { content: 'hello', messageId: 'u1' }),
      ev(2, 'assistant/text', { content: 'old answer', messageId: 'a1' }),
      ev(3, 'session/message_projection', {
        deletedMessageRanges: [{ startSeq: 2, endSeq: 2 }],
        messageOverrides: { u1: { content: 'hello edited' } },
      }),
    ];
    const first = deriveSessionSurface(base);
    expect(first.messages.map((m) => m.id)).toEqual(['u1']);
    expect(first.messages[0]?.content).toBe('hello edited');
    expect(first.logOnlyEvents.map((e) => e.type)).toEqual([
      'session/message_projection',
    ]);

    const next: LiriEvent[] = [
      ...base,
      ev(4, 'session/message_projection', {
        deletedMessageRanges: [{ startSeq: 2, endSeq: 2 }],
        messageOverrides: { u1: { content: 'hello final' } },
      }),
    ];
    const second = deriveSessionSurface(next);
    expect(second.messages.map((m) => m.id)).toEqual(['u1']);
    expect(second.messages[0]?.content).toBe('hello final');
    // 旧 metadata 兼容覆盖先应用，事件内快照权威胜出（不被 stale metadata 反向覆盖）
    const withLegacyOverlay = deriveSessionSurface(next, {
      messageOverrides: { u1: { content: 'stale metadata' } },
    });
    expect(withLegacyOverlay.messages[0]?.content).toBe('hello final');
  });

  test('provider 追加投影事件：内核读取与搜索应用事件快照', async () => {
    const root = newRoot();
    const dataDir = join(root, 'data');
    const hash = 'hash-test';
    const policyPath = join(dataDir, 'session-kernel-canary.json');
    const kernelRoot = join(dataDir, 'session-kernel');
    mkdirSync(dataDir, { recursive: true });
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-proj');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'user/message',
      time: 2,
      data: { content: 'keep me', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'assistant/text',
      time: 3,
      data: { content: 'deleted-secret', messageId: 'a1' },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'turn/end',
      time: 4,
      data: { turn: 1, finishReason: 'stop' },
      schemaVersion: 1,
    });
    await writer.close();

    const provider = createKernelRuntimeProvider({
      dataDir,
      worktreeHash: hash,
    });
    const projection = createGatewayKernelProjection(provider);
    expect(projection).not.toBeNull();
    const appended = await projection!.appendProjection('s-proj', {
      deletedMessageRanges: [{ startSeq: 3, endSeq: 3 }],
      messageOverrides: { u1: { content: 'edited text' } },
    });
    expect(appended).toEqual({ ok: true });

    const hook = provider.getKernelStreamRead();
    const messages = await hook!.readSessionMessages('s-proj');
    expect(messages?.map((m) => m.id)).toEqual(['u1']);
    expect(messages?.[0]?.content).toBe('edited text');

    const deletedSearch = await provider.searchKernelMessages('deleted-secret');
    expect(deletedSearch?.results ?? []).toEqual([]);
    const editedSearch = await provider.searchKernelMessages('edited text');
    expect(editedSearch?.results.length ?? 0).toBeGreaterThan(0);

    // 追加空快照（模拟冷会话 metadata 缺失）不得覆盖既有删除/编辑覆盖
    const appendedAgain = await projection!.appendProjection('s-proj', {});
    expect(appendedAgain).toEqual({ ok: true });
    const messagesAfter = await hook!.readSessionMessages('s-proj');
    expect(messagesAfter?.map((m) => m.id)).toEqual(['u1']);
    expect(messagesAfter?.[0]?.content).toBe('edited text');
    await provider.close();
  });

  test('MessageMutation.updateMessageBlocks 追加内核投影事件快照', async () => {
    const session = {
      id: 's-proj',
      metadata: {} as Record<string, unknown>,
    };
    const gateway = {
      getSession: async () => ({
        metadata: session.metadata as Record<string, unknown>,
      }),
      updateSession: async () => {},
    };
    const calls: Array<{ sessionId: string; overlay: unknown }> = [];
    setSessionGatewayKernelProjectionProvider(() => ({
      appendProjection: async (sessionId, overlay) => {
        calls.push({ sessionId, overlay });
        return { ok: true };
      },
    }));
    const mutation = new MessageMutation({
      getChatManager: () =>
        ({
          updateMessageBlocks: async () => {},
          getSessionGateway: () => gateway,
        }) as never,
      getSessionManager: () =>
        ({
          getSession: () => session,
          updateSession: () => {},
        }) as never,
      getCleanupOrphanAttachments: () => async () => {},
      getDeriveSessionMessagesFromEvents: () => async () => null,
    });

    await mutation.updateMessageBlocks(
      's-proj',
      'u1',
      [{ id: 'blk_1', type: 'text', content: 'new text' }],
      'new text',
      { content: 'new text' }
    );

    expect(calls).toEqual([
      {
        sessionId: 's-proj',
        overlay: {
          deletedMessageRanges: [],
          messageOverrides: { u1: { content: 'new text' } },
        },
      },
    ]);
  });
});
