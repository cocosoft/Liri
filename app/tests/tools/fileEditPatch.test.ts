/**
 * #1617：file_edit patch 文本编辑形态（统一 diff，多 hunk，原子应用，兼容 replace）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FILE_EDIT_MAX_PATCH_BYTES,
  FileEditTool,
} from '@openliri/tool-workspace';
import { ToolUtils } from '@openliri/tool-base/utils/ToolUtils';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const dir = mkdtempSync(join(tmpdir(), 'file-edit-patch-'));
const ctx = {
  sessionId: 'test-patch-session',
  options: { cwd: dir },
} as unknown as ToolUseContext;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
function seed(content: string): string {
  seq += 1;
  const name = `patch-case-${seq}.md`;
  writeFileSync(join(dir, name), content, 'utf-8');
  return name;
}

describe('file_edit patch 文本编辑形态', () => {
  it('replace 模式允许 new_string 为空串（一对一删除匹配文本，oneOf 不误判缺失）', () => {
    const tool = new FileEditTool();
    expect(
      tool.validateInput({
        file_path: 'x.txt',
        old_string: 'foo',
        new_string: '',
      }).result
    ).toBe(true);
    expect(
      ToolUtils.validateInput(tool as never, {
        file_path: 'x.txt',
        old_string: 'foo',
        new_string: '',
      })
    ).toEqual({ valid: true, error: null });
  });
  it('单 hunk 文本替换成功并保留换行', async () => {
    const name = seed('alpha\nbeta\ngamma\n');
    const result = await new FileEditTool().execute(
      {
        file_path: name,
        patch: '@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n',
      },
      ctx
    );
    expect(result.success).not.toBe(false);
    expect((result.data as { replaced?: boolean }).replaced).toBe(true);
    expect(readFileSync(join(dir, name), 'utf-8')).toBe(
      'alpha\nBETA\ngamma\n'
    );
  });

  it('多 hunk 一次性原子应用', async () => {
    const name = seed('one\ntwo\nthree\nfour\nfive\n');
    const patch = [
      '@@ -1,2 +1,2 @@',
      '-one',
      '+ONE',
      ' two',
      '@@ -4,2 +4,2 @@',
      ' four',
      '-five',
      '+FIVE',
      '',
    ].join('\n');
    const result = await new FileEditTool().execute(
      { file_path: name, patch },
      ctx
    );
    expect(result.success).not.toBe(false);
    expect(readFileSync(join(dir, name), 'utf-8')).toBe(
      'ONE\ntwo\nthree\nfour\nFIVE\n'
    );
  });

  it('上下文不匹配 ⇒ 失败且文件保持不变', async () => {
    const name = seed('alpha\nbeta\n');
    const result = await new FileEditTool().execute(
      {
        file_path: name,
        patch: '@@ -1,1 +1,1 @@\n-missing\n+new\n',
      },
      ctx
    );
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(String(result.error)).toContain('hunk');
    expect(readFileSync(join(dir, name), 'utf-8')).toBe('alpha\nbeta\n');
  });

  it('patch 与 old_string/new_string 混用 ⇒ 校验拒绝', async () => {
    const name = seed('alpha\n');
    const result = await new FileEditTool().execute(
      {
        file_path: name,
        old_string: 'alpha',
        new_string: 'beta',
        patch: '@@ -1,1 +1,1 @@\n-alpha\n+beta\n',
      },
      ctx
    );
    expect(result.success).toBe(false);
    expect(String(result.error ?? result.data)).toContain('not both');
    expect(readFileSync(join(dir, name), 'utf-8')).toBe('alpha\n');
  });

  it('patch 超过上限 ⇒ 提前拒绝且文件不变', async () => {
    const name = seed('x\n');
    const tooLarge = `@@ -1,1 +1,1 @@\n-x\n+${'a'.repeat(
      FILE_EDIT_MAX_PATCH_BYTES + 10
    )}`;
    const result = await new FileEditTool().execute(
      { file_path: name, patch: tooLarge },
      ctx
    );
    expect(result.success).toBe(false);
    expect(String(result.error ?? result.data)).toContain('过大');
    expect(readFileSync(join(dir, name), 'utf-8')).toBe('x\n');
  });

  it('validateInput 强制 patch 或 old/new 二选一；参数声明同步', () => {
    const tool = new FileEditTool();
    expect(
      tool.validateInput?.({
        file_path: 'a.txt',
        patch: '@@ -1,1 +1,1 @@\n-a\n+b\n',
      })?.result
    ).toBe(true);
    expect(
      tool.validateInput?.({
        file_path: 'a.txt',
        old_string: 'a',
        new_string: 'b',
      })?.result
    ).toBe(true);
    expect(
      tool.validateInput?.({
        file_path: 'a.txt',
        old_string: 'a',
        new_string: 'b',
        patch: '@@ -1,1 +1,1 @@\n-a\n+b\n',
      })?.result
    ).toBe(false);
    expect(tool.validateInput?.({ file_path: 'a.txt' })?.result).toBe(false);

    const params = tool.params;
    expect(params.find((p) => p.name === 'old_string')?.required).toBe(false);
    expect(params.find((p) => p.name === 'new_string')?.required).toBe(false);
    const patch = params.find((p) => p.name === 'patch');
    expect(patch?.required).toBe(false);
    expect(patch?.type).toBe('string');
    expect(tool.oneOf).toEqual([['patch'], ['old_string', 'new_string']]);
  });
});
