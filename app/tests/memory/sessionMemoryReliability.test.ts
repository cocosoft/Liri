/**
 * GitHub #96：会话记忆可靠性（读取失败保护 + 每会话提取单飞 + 降级路径进度不丢）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SessionMemoryManager as ServiceMemoryManager } from '@openliri/service/session/memory/SessionMemoryManager';
import { SessionMemoryManager } from '../../src/chat/services/SessionMemoryManager';

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

function makeService(): ServiceMemoryManager {
  const dir = mkdtempSync(join(tmpdir(), 'session-memory-reliability-'));
  createdDirs.push(dir);
  return new ServiceMemoryManager(dir);
}

async function waitFor(
  condition: () => boolean,
  timeoutMs: number = 1000
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (condition()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timeout');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const EXTRACTED_MEMORY = '# Session Memory\n\n## 关键讨论\n\n- 提炼完成\n';

function makeAppManager(
  service: ServiceMemoryManager,
  sessionId: string,
  extractor: { calls: () => void; gate: Promise<string> }
): SessionMemoryManager {
  const sessionAccess = {
    getMemoryManager: () => service,
    getMemoryTemplate: () => '# Session Memory\n\n_暂无记录_\n',
    createMemoryExtractor: () => ({
      extract: async () => {
        extractor.calls();
        return extractor.gate;
      },
    }),
  };
  const llmClient = {
    sendMessage: async () => ({ content: EXTRACTED_MEMORY }),
  };
  const chatSessions = new Map([
    [sessionId, { metadata: {}, messages: [] as unknown[] }],
  ]);
  return new SessionMemoryManager(
    sessionAccess as never,
    () => llmClient as never,
    chatSessions as never
  );
}

describe('loadMemory：区分 ENOENT 与其他读取/解析错误', () => {
  it('文件缺失 ⇒ 安全空记忆（ok=true）', () => {
    const service = makeService();
    const result = service.tryLoadMemory('sess-missing');

    expect(result.ok).toBe(true);
    expect(result.memory.items).toEqual([]);
  });

  it('内容损坏 ⇒ ok=false，且 loadMemory 仍向后兼容返回空记忆', () => {
    const service = makeService();
    const sessionId = 'sess-corrupt';
    const path = service.getMemoryPath(sessionId);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'not a memory markdown file', 'utf-8');

    const result = service.tryLoadMemory(sessionId);
    expect(result.ok).toBe(false);
    expect(() => service.loadMemory(sessionId)).not.toThrow();
    expect(service.loadMemory(sessionId).items).toEqual([]);
  });

  it('损坏的记忆文件不会被 accumulate 覆盖', () => {
    const service = makeService();
    const sessionId = 'sess-corrupt-accumulate';
    const path = service.getMemoryPath(sessionId);
    mkdirSync(dirname(path), { recursive: true });
    const corrupt = 'not a memory markdown file';
    writeFileSync(path, corrupt, 'utf-8');

    const appManager = makeAppManager(service, sessionId, {
      calls: () => 0,
      gate: Promise.resolve(EXTRACTED_MEMORY),
    });
    appManager.accumulate(sessionId, 'u1', 'a1', 6000, 0);
    appManager.accumulate(sessionId, 'u2', 'a2', 12000, 0);

    expect(readFileSync(path, 'utf-8')).toBe(corrupt);
  });
});

describe('SessionMemoryManager.accumulate：每会话提取单飞', () => {
  it('提取在途时后续轮次不重复启动提取器，完成后进度保留且锁释放', async () => {
    const service = makeService();
    const sessionId = 'sess-flight';
    service.initMemory(sessionId);

    let resolveGate!: (value: string) => void;
    const gate = new Promise<string>((resolve) => {
      resolveGate = resolve;
    });
    let extractCalls = 0;
    const manager = makeAppManager(service, sessionId, {
      calls: () => {
        extractCalls += 1;
      },
      gate,
    });

    // 第一轮触发（6000 >= 5000）；第二、三轮在提取未完成时达到阈值
    manager.accumulate(sessionId, 'u1', 'a1', 6000, 0);
    manager.accumulate(sessionId, 'u2', 'a2', 7000, 0);
    manager.accumulate(sessionId, 'u3', 'a3', 12000, 0);

    await waitFor(() => extractCalls >= 1);
    expect(extractCalls).toBe(1);

    resolveGate(EXTRACTED_MEMORY);
    await waitFor(() =>
      service
        .loadMemory(sessionId)
        .items.some((item) => item.content.includes('提炼完成'))
    );

    // 提取期间累计的新增进度不能被提炼写回清零或回退
    const afterExtraction = service.loadMemory(sessionId);
    expect(afterExtraction.processedTokens).toBe(6000);
    expect(afterExtraction.lastPromptTokens).toBe(12000);

    // 锁已释放：后续新增量达到阈值可再次触发
    manager.accumulate(sessionId, 'u4', 'a4', 18000, 0);
    await waitFor(() => extractCalls >= 2);
    expect(extractCalls).toBe(2);
  });

  it('无 LLM 降级路径同样单飞，且不覆盖提取期间的新增进度', async () => {
    const service = makeService();
    const sessionId = 'sess-flight-fallback';
    service.initMemory(sessionId);

    const sessionAccess = {
      getMemoryManager: () => service,
      getMemoryTemplate: () => '# Session Memory\n\n_暂无记录_\n',
      createMemoryExtractor: () => ({
        extract: async () => EXTRACTED_MEMORY,
      }),
    };
    const manager = new SessionMemoryManager(
      sessionAccess as never,
      () => undefined,
      new Map([[sessionId, { metadata: {}, messages: [] }]]) as never
    );

    manager.accumulate(sessionId, 'u1', 'a1', 6000, 0);
    manager.accumulate(sessionId, 'u2', 'a2', 12000, 0);

    await waitFor(() =>
      service.loadMemory(sessionId).items.some((item) => item.content === 'u1')
    );
    // 等待可能存在的降级 setImmediate 全部完成
    await new Promise((resolve) => setTimeout(resolve, 30));

    const memory = service.loadMemory(sessionId);
    expect(memory.items.filter((item) => item.content === 'u1')).toHaveLength(
      1
    );
    expect(memory.processedTokens).toBe(6000);
    expect(memory.lastPromptTokens).toBe(12000);
  });
});
