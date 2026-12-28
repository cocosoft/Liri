import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('定时修剪会话广播（Issue #1789）', () => {
  test('spiWiring 的 prunedSessionCleanup 回调广播 session:deleted', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/entrypoints/spiWiringTail.ts'),
      'utf8'
    );
    expect(src).toContain('registerPrunedSessionCleanup');
    expect(src).toContain(
      "broadcastEvent('session:deleted', { id: sessionId })"
    );
  });
});
