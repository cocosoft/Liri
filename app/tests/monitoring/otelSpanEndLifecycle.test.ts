/**
 * #1846：通过 OTelTracing 创建的 span 必须经 endSpan/endSpanSafe 结束，
 * 直接调用 span.end() 会绕过 activeSpans/spanMeta 清理，造成 stale span 泄漏。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const files = [
  'src/infrastructure/http/handlers/project-file-handlers.ts',
  'src/infrastructure/http/handlers/project-artifact-handlers.ts',
  'src/infrastructure/http/handlers/project-handlers.ts',
  'src/workspace/CouncilEngine.ts',
  'src/workspace/CouncilOrchestrator.ts',
  'src/workspace/ProjectItemStore.ts',
  'src/workspace/ProjectStore.ts',
  'src/workspace/WorkItemStore.ts',
  'src/chat/services/ToolExecutionService.ts',
];

const read = (rel: string): string =>
  readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

describe('#1846 OTel span 结束必须经过 OTelTracing 登记表清理', () => {
  it('禁止直接调用 span?.end()/toolSpan.end() 绕过 OTelTracing', () => {
    const offenders: string[] = [];
    for (const rel of files) {
      const src = read(rel);
      if (/\b(?:toolSpan|span)\??\.end\(\)/.test(src)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it('相关文件通过 endSpanSafe/endSpan 结束 span', () => {
    for (const rel of files) {
      const src = read(rel);
      expect(src).toMatch(/otel\.endSpan(?:Safe)?\(/);
    }
  });
});
