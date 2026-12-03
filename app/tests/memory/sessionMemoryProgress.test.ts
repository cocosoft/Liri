/**
 * 会话记忆的**累计进度**与触发口径（2026-12-03）
 *
 * 真机 `session_mx750bpp9ba2bf2918`：7 轮对话 / 170+ 次请求后 `memory.md` 仍只有空模板。
 * 两个根因：
 *  1. `accumulateTurn` 只改内存对象，未触发提炼时从不落盘 ⇒ 下一轮从模板重新读到 0，
 *     阈值实际退化成「单轮达标」；
 *  2. 流式收尾读 `usage.inputTokens`，而 provider 返回的是 `prompt_tokens` ⇒ token 恒记 0。
 *
 * 本用例锁住第 1 条的落盘与跨轮累计；第 2 条由 `extractUsage` 的统一归一承担。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  const dir = mkdtempSync(join(tmpdir(), 'session-memory-progress-'));
  createdDirs.push(dir);
  return new ServiceMemoryManager(dir);
}

describe('saveProgress：未达阈值也保留累计进度', () => {
  it('累计 token / 工具调用落盘，下一轮 loadMemory 可续读', () => {
    const service = makeService();
    const sessionId = 'sess-progress';
    service.initMemory(sessionId);

    const first = service.accumulateTurn(service.loadMemory(sessionId), {
      userMessage: 'u1',
      assistantResponse: 'a1',
      tokens: 3000,
      toolCalls: 2,
    });
    expect(first.shouldTrigger).toBe(false);
    service.saveProgress(first.memory);

    const reloaded = service.loadMemory(sessionId);
    expect(reloaded.processedTokens).toBe(3000);
    expect(reloaded.processedToolCalls).toBe(2);
  });
});

describe('writeRawMemory：刷新提炼结果的头部元数据', () => {
  it('旧时间戳 / 旧计数 ⇒ 写出后刷新时间并将计数归零（正文保留）', () => {
    const service = makeService();
    const sessionId = 'sess-raw';
    service.initMemory(sessionId);

    const stale = [
      '# Session Memory',
      '',
      '> 自动维护 | 更新: 2020-01-01T00:00:00.000Z',
      '> processedTokens: 4200 | processedToolCalls: 9',
      '',
      '## 关键讨论',
      '',
      '- 提炼后的新内容',
    ].join('\n');

    service.writeRawMemory(sessionId, stale);
    const raw = readFileSync(service.getMemoryPath(sessionId), 'utf-8');

    expect(raw).not.toContain('2020-01-01T00:00:00.000Z');
    expect(raw).toMatch(/> 自动维护 \| 更新: \d{4}-\d{2}-\d{2}T/);
    expect(raw).toContain('> processedTokens: 0 | processedToolCalls: 0');
    expect(raw).toContain('- 提炼后的新内容');
  });

  it('缺少头部 ⇒ 补在标题后，正文不丢', () => {
    const service = makeService();
    const sessionId = 'sess-raw-missing';
    service.initMemory(sessionId);

    service.writeRawMemory(
      sessionId,
      '# Session Memory\n\n## 关键讨论\n\n- 只有正文'
    );
    const raw = readFileSync(service.getMemoryPath(sessionId), 'utf-8');

    expect(raw).toMatch(/> 自动维护 \| 更新: \d{4}-\d{2}-\d{2}T/);
    expect(raw).toContain('> processedTokens: 0 | processedToolCalls: 0');
    expect(raw).toContain('- 只有正文');
  });
});

describe('SessionMemoryManager.accumulate：跨轮累计触发提炼', () => {
  it('两轮各 3000 token（单轮不达 5000）⇒ 第二轮触发提炼并落盘', async () => {
    const service = makeService();
    const sessionId = 'sess-accumulate';
    service.initMemory(sessionId);

    const extracted = '# Session Memory\n\n## 关键讨论\n\n- 提炼完成\n';
    const sessionAccess = {
      getMemoryManager: () => service,
      getMemoryTemplate: () => '# Session Memory\n\n_暂无记录_\n',
      createMemoryExtractor: () => ({
        extract: async () => extracted,
      }),
    };
    const llmClient = {
      sendMessage: async () => ({ content: extracted }),
    };
    const chatSessions = new Map([[sessionId, { metadata: {}, messages: [] }]]);

    // 模拟真实装配顺序：`wireChatFacades` 先构造，`setLLMClient()` 之后才注入客户端
    // ⇒ 类必须**惰性读取**，否则永远走「无 LLM」降级（只会追加用户原话）。
    let lazyClient: typeof llmClient | undefined;
    const manager = new SessionMemoryManager(
      sessionAccess as never,
      () => lazyClient as never,
      chatSessions as never
    );
    lazyClient = llmClient;

    manager.accumulate(sessionId, 'u1', 'a1', 3000, 1);
    // 未达阈值 ⇒ 进度必须已落盘（否则下一轮从 0 重算）
    expect(service.loadMemory(sessionId).processedTokens).toBe(3000);

    manager.accumulate(sessionId, 'u2', 'a2', 3000, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(readFileSync(service.getMemoryPath(sessionId), 'utf-8')).toContain(
      '提炼完成'
    );
  });
});
