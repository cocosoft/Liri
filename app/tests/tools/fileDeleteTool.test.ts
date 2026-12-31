/**
 * Issue #2795：工作区单文件删除工具（与 file_write 对称）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileDeleteTool } from '@openliri/tool-workspace';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const dir = mkdtempSync(join(tmpdir(), 'file-delete-tool-'));
const tool = new FileDeleteTool();
const ctx = { options: { cwd: dir } } as unknown as ToolUseContext;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('FileDeleteTool', () => {
  it('删除工作区内的普通文件并返回实际绝对路径', async () => {
    const file = join(dir, 'victim.txt');
    writeFileSync(file, 'x');
    const result = await tool.execute(
      { file_path: 'victim.txt' },
      ctx
    );
    expect(result.success).not.toBe(false);
    expect(String(result.data ?? '')).toContain(file);
    expect(existsSync(file)).toBe(false);
  });

  it('文件不存在 ⇒ not_found；目录 ⇒ 拒绝且不递归删除', async () => {
    const missing = await tool.execute({ file_path: 'missing.txt' }, ctx);
    expect(missing.success).toBe(false);
    expect(missing.failureKind).toBe('not_found');

    const sub = join(dir, 'subdir');
    mkdirSync(sub, { recursive: true });
    const dirResult = await tool.execute({ file_path: 'subdir' }, ctx);
    expect(dirResult.success).toBe(false);
    expect(existsSync(sub)).toBe(true);
  });

  it('空 file_path ⇒ tool_error', async () => {
    const result = await tool.execute({ file_path: '  ' }, ctx);
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
  });
});
