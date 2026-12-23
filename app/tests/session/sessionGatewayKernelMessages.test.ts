/**
 * 阶段 P3：SessionGateway.getMessages 可选内核读钩子测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionGateway } from '@modules/session/SessionGateway';
import { setSessionGatewayKernelReadProvider } from '@modules/session';
import { StorageType } from '@modules/session/storage/UnifiedStorage';
import {
  MessageRole,
  MessageType,
  type UnifiedMessage,
} from '@modules/session/types/UnifiedMessage';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-kernel-msgs-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  setSessionGatewayKernelReadProvider(null);
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function msg(id: string, content: string): UnifiedMessage {
  return {
    id,
    sessionId: 's1',
    type: MessageType.USER,
    role: MessageRole.USER,
    content,
    timestamp: 1000,
  };
}

describe('SessionGateway 内核消息读取钩子（P3）', () => {
  test('钩子返回数组 ⇒ 内核接管并透传分页选项', async () => {
    const root = newRoot();
    const seen: Array<{ sessionId: string; options?: unknown }> = [];
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        getMessages: async (sessionId, options) => {
          seen.push({ sessionId, options });
          return [msg('k1', 'from-kernel')];
        },
      },
    });
    const list = await gateway.getMessages('s1', { limit: 5, offset: 1 });
    expect(list.map((m) => [m.id, m.content])).toEqual([['k1', 'from-kernel']]);
    expect(seen).toEqual([
      { sessionId: 's1', options: { limit: 5, offset: 1 } },
    ]);
  });

  test('全局提供器（生产启动注册路径）在无显式配置时生效', async () => {
    const root = newRoot();
    setSessionGatewayKernelReadProvider(() => ({
      getMessages: async () => [msg('g1', 'from-global-provider')],
    }));
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
    });
    const list = await gateway.getMessages('s-any');
    expect(list.map((m) => [m.id, m.content])).toEqual([
      ['g1', 'from-global-provider'],
    ]);
  });

  test('钩子返回 null 或抛错 ⇒ 回退旧存储', async () => {
    const root = newRoot();
    const nullGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: { getMessages: async () => null },
    });
    expect(await nullGateway.getMessages('s-none')).toEqual([]);

    const throwGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        getMessages: async () => {
          throw new Error('kernel read boom');
        },
      },
    });
    expect(await throwGateway.getMessages('s-none')).toEqual([]);
  });
});
