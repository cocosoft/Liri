/**
 * file_edit 替换字面量 $ 与 linesChanged 语义回归
 * （issue #2262 / #2264）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEditTool } from '@openliri/tool-workspace';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const dir = mkdtempSync(join(tmpdir(), 'file-edit-dollar-lines-'));
const ctx = {
  sessionId: 'test-dollar-lines',
  options: { cwd: dir },
} as unknown as ToolUseContext;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
function seed(content: string): string {
  seq += 1;
  const name = `case-${seq}.txt`;
  writeFileSync(join(dir, name), content, 'utf-8');
  return name;
}

describe('file_edit $ 字面量（issue #2262）', () => {
  it('replace 与 replaceAll 不解释 $& / $$ 等替换模板', async () => {
    const tool = new FileEditTool();
    const name = seed('foo\nbar\n');
    const single = await tool.execute(
      { file_path: name, old_string: 'foo', new_string: 'a$&b' },
      ctx
    );
    expect(single.success).not.toBe(false);
    expect(readFileSync(join(dir, name), 'utf-8')).toBe('a$&b\nbar\n');

    const allName = seed('foo\nfoo\n');
    const all = await tool.execute(
      {
        file_path: allName,
        old_string: 'foo',
        new_string: 'a$&b',
        replace_all: true,
      },
      ctx
    );
    expect(all.success).not.toBe(false);
    expect(readFileSync(join(dir, allName), 'utf-8')).toBe('a$&b\na$&b\n');
  });
});

describe('file_edit linesChanged（issue #2264）', () => {
  it('replace / patch / replaceAll 同行替换均返回非零变更行数', async () => {
    const tool = new FileEditTool();
    const name = seed('alpha\nbeta\n');

    const replaceRes = await tool.execute(
      { file_path: name, old_string: 'alpha', new_string: 'ALPHA' },
      ctx
    );
    expect(
      (replaceRes.data as { linesChanged?: number }).linesChanged
    ).toBeGreaterThan(0);

    const patchRes = await tool.execute(
      {
        file_path: name,
        patch: '@@ -1,1 +1,1 @@\n-ALPHA\n+alpha\n',
      },
      ctx
    );
    expect(
      (patchRes.data as { linesChanged?: number }).linesChanged
    ).toBeGreaterThan(0);

    const allRes = await tool.execute(
      {
        file_path: name,
        old_string: 'alpha',
        new_string: 'ONE',
        replace_all: true,
      },
      ctx
    );
    expect((allRes.data as { linesChanged?: number }).linesChanged).toBe(1);
  });
});
