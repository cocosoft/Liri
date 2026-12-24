import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { KernelSessionRuntime } from '@modules/session/kernel/KernelSessionRuntime';
import { SessionCanaryPolicyStore } from '@modules/session/kernel/SessionCanaryPolicy';
import type { SessionPersistencePort } from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-read-cache-'));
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

describe('KernelSessionRuntime.readAllEvents 内存缓存', () => {
  test('重复读取命中缓存，追加事件后按 stat 失效并读到新事件', async () => {
    const root = newRoot();
    const kernelDir = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelDir);
    const writer = await port.openForWrite('s-cache');
    await writer.append({ type: 'turn/start', time: 1, data: { turn: 1 } });
    await writer.append({
      type: 'user/message',
      time: 2,
      data: { content: 'hi', messageId: 'u1' },
    });
    await writer.close();

    let openCalls = 0;
    const countedPort: SessionPersistencePort = {
      list: () => port.list(),
      stat: (id) => port.stat(id),
      openReadOnly: async (id) => {
        openCalls += 1;
        return port.openReadOnly(id);
      },
      openForWrite: (id) => port.openForWrite(id),
      delete: (id) => port.delete(id),
    } as SessionPersistencePort;
    const runtime = new KernelSessionRuntime({
      port: countedPort,
      store: new SessionCanaryPolicyStore(join(root, 'policy.json')),
      legacyFilePathForSession: () => join(root, 'missing.jsonl'),
    });

    const first = await runtime.readAllEvents('s-cache');
    expect(first.length).toBe(2);
    expect(openCalls).toBe(1);

    const second = await runtime.readAllEvents('s-cache');
    expect(second.length).toBe(2);
    expect(openCalls).toBe(1);

    const writer2 = await port.openForWrite('s-cache');
    await writer2.append({
      type: 'assistant/text',
      time: 3,
      data: { content: 'ok', messageId: 'a1' },
    });
    await writer2.close();
    const third = await runtime.readAllEvents('s-cache');
    expect(third.length).toBe(3);
    expect(openCalls).toBe(2);
  });
});
