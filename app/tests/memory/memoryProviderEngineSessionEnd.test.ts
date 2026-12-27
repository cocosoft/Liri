/**
 * GitHub #1143：onSessionEnd 后清空 activeSession，不再注入旧会话/转发 turn。
 */
import { describe, expect, it } from 'bun:test';
import {
  MemoryProviderEngine,
  type MemoryProvider,
} from '@openliri/infra/memory/MemoryProviderEngine';

function makeProvider(): {
  provider: MemoryProvider;
  capturedTurns: string[];
  endedSessions: string[];
} {
  const capturedTurns: string[] = [];
  const endedSessions: string[] = [];
  const provider: MemoryProvider = {
    id: 'p1',
    name: 'Provider 1',
    enabled: true,
    async initialize() {},
    async systemPromptBlock(sessionId) {
      return `block:${sessionId}`;
    },
    async retrieve() {
      return null;
    },
    async captureTurn(sessionId) {
      capturedTurns.push(sessionId);
    },
    async onSessionEnd(sessionId) {
      endedSessions.push(sessionId);
    },
    async dispose() {},
  };
  return { provider, capturedTurns, endedSessions };
}

describe('MemoryProviderEngine onSessionEnd（#1143）', () => {
  it('会话结束后 buildSystemPrompt 为空且不再转发 turn', async () => {
    const engine = new MemoryProviderEngine();
    const { provider, capturedTurns, endedSessions } = makeProvider();
    engine.register(provider);
    await engine.initializeAll('s1');
    expect(await engine.buildSystemPrompt()).toContain('block:s1');

    await engine.onSessionEnd();
    expect(endedSessions).toEqual(['s1']);
    expect(await engine.buildSystemPrompt()).toBe('');
    await engine.syncTurnAll('u', 'a');
    expect(capturedTurns).toEqual([]);
  });
});
