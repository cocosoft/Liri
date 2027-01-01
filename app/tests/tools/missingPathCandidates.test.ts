/**
 * Issue #2798：file_read / grep 路径不存在时按文件名给出工作区候选。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileReadTool, GrepTool } from '@openliri/tool-workspace';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const root = mkdtempSync(join(tmpdir(), 'missing-path-candidates-'));
const ctx = { options: { cwd: root } } as unknown as ToolUseContext;

mkdirSync(join(root, 'app', 'src', 'chat'), { recursive: true });
writeFileSync(
  join(root, 'app', 'src', 'chat', 'toolTurnBudget.ts'),
  'export {};'
);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('missing path basename candidates', () => {
  it('file_read 猜错目录时给出工作区同名文件候选', async () => {
    const result = await new FileReadTool().execute(
      { file_path: 'packages/query/src/query/toolTurnBudget.ts' },
      ctx
    );
    const text = String(result.data ?? '');
    expect(text).toContain('toolTurnBudget.ts');
    expect(text).toContain('app');
    expect(result.failureKind).toBe('not_found');
  });

  it('grep 搜索路径不存在时也给出候选', async () => {
    const result = await new GrepTool().execute(
      {
        pattern: 'x',
        searchPath: 'packages/query/src/query/toolTurnBudget.ts',
      },
      ctx
    );
    expect(JSON.stringify(result)).toContain('toolTurnBudget.ts');
  });
});
