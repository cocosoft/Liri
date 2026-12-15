/**
 * B19（P1-2 / P2-6）：摘要上卷清洗与累计计数头单调不减。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SessionMemoryManager as CoreMemoryManager } from '@openliri/service/session/memory/SessionMemoryManager';
import {
  SessionMemoryManager,
  cleanSummaryForMemory,
} from '../../src/chat/services/SessionMemoryManager';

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

function makeCore(): CoreMemoryManager {
  const dir = mkdtempSync(join(tmpdir(), 'session-memory-rollup-'));
  createdDirs.push(dir);
  return new CoreMemoryManager(dir);
}

function makeAppManager(core: CoreMemoryManager): SessionMemoryManager {
  return new SessionMemoryManager(
    { getMemoryManager: () => core } as never,
    () => undefined,
    new Map()
  );
}

describe('cleanSummaryForMemory', () => {
  it('剥离 <system-info> 模板、重复摘要头与相邻重复行，并限制长度', () => {
    const raw = [
      '<system-info>',
      '## 任务概览',
      '模板污染正文',
      '</system-info>',
      '[Previous conversation summary]',
      '真实摘要一',
      '[Previous conversation summary]',
      '真实摘要一',
      '真实摘要二',
    ].join('\n');
    const cleaned = cleanSummaryForMemory(raw);
    expect(cleaned).not.toContain('<system-info>');
    expect(cleaned).not.toContain('模板污染正文');
    expect(cleaned).not.toContain('[Previous conversation summary]');
    expect(cleaned).toBe('真实摘要一\n真实摘要二');
    expect(cleanSummaryForMemory('长'.repeat(1200)).length).toBe(1000);
    expect(cleanSummaryForMemory('<system-info>only</system-info>')).toBe('');
  });
});

describe('rollupSummary：清洗后再入 memory.md 且不重置累计计数', () => {
  it('上卷摘要去除模板且保留 processedTokens/processedToolCalls', () => {
    const core = makeCore();
    const appManager = makeAppManager(core);
    const sessionId = 'sess-rollup-clean';

    core.initMemory(sessionId);
    const progressed = core.accumulateTurn(core.loadMemory(sessionId), {
      userMessage: 'u',
      assistantResponse: 'a',
      tokens: 3000,
      toolCalls: 2,
    });
    core.saveProgress(progressed.memory);

    appManager.rollupSummary(
      sessionId,
      '<system-info>\n## 任务概览\n污染\n</system-info>\n[Previous conversation summary]\n有效结论',
      ['关键词']
    );

    const raw = readFileSync(core.getMemoryPath(sessionId), 'utf-8');
    expect(raw).not.toContain('<system-info>');
    expect(raw).not.toContain('[Previous conversation summary]');
    expect(raw).toContain('有效结论');
    expect(raw).toContain('> processedTokens: 3000 | processedToolCalls: 2');
    const reloaded = core.loadMemory(sessionId);
    expect(reloaded.processedTokens).toBe(3000);
    expect(reloaded.processedToolCalls).toBe(2);
  });

  it('纯模板摘要清洗后为空 ⇒ 跳过上卷（不写空摘要项）', () => {
    const core = makeCore();
    const appManager = makeAppManager(core);
    const sessionId = 'sess-rollup-empty';
    core.initMemory(sessionId);

    appManager.rollupSummary(
      sessionId,
      '<system-info>\n## 任务概览\n只有模板\n</system-info>'
    );

    const raw = readFileSync(core.getMemoryPath(sessionId), 'utf-8');
    expect(raw).not.toContain('【会话阶段摘要】');
  });
});
