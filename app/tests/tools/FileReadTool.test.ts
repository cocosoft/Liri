// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * FileReadTool 大文件分段读取测试（2026-09-03）
 *
 * 根因修复验证：此前 >10MiB 文件无论是否带 offset/limit 一律拒绝（"File too large"），
 * 模型陷入"读大日志失败 → 反复探测"空转直至 50 轮超限中断。
 * 修复后：带 offset 的分段读取放行（整读后切片返回）；无 offset 拒绝并给出分段指引。
 */
import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { writeFileSync, rmSync, mkdtempSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readFile } from '../../src/tools/FileReadTool/FileReadTool';
import { FileReadTool } from '../../src/tools/FileReadTool/FileReadTool';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

describe('FileReadTool — 大文件分段读取（>10MiB）', () => {
  // 构造 ~10.6MiB 文本文件（5500 行 × 2000 字符），utf8（native 编码检测不可用时走 utf8 fallback）
  const dir = mkdtempSync(join(tmpdir(), 'fileread-test-'));
  const bigPath = join(dir, 'big.log');
  const line = 'x'.repeat(1999); // + \n = 2000 bytes/行
  let totalLines = 0;

  beforeAll(() => {
    const rows: string[] = [];
    for (let i = 0; i < 5500; i++) rows.push(line);
    totalLines = rows.length;
    writeFileSync(bigPath, rows.join('\n') + '\n');
    // 确保确实超过 10MiB 上限
    expect(statSync(bigPath).size).toBeGreaterThan(10 * 1024 * 1024);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('无 offset 读 >10MiB 文件 → 拒绝且报错含分段读取指引', () => {
    expect(() => readFile({ filePath: bigPath })).toThrow(
      /Use segmented reads/
    );
  });

  test('带 offset/limit 分段读取超限文件 → 成功返回对应区间', () => {
    const r = readFile({ filePath: bigPath, offset: 1, limit: 3 });
    // 尾行换行导致 split 多一个空串项（5500 内容行 + 1 尾空），断言宽松至 >= 内容行数
    expect(r.totalLines).toBeGreaterThanOrEqual(totalLines);
    expect(r.lineCount).toBe(3);
    expect(r.content.split('\n').filter(Boolean)).toHaveLength(3);
    expect(r.content.length).toBeGreaterThan(0);
    expect(r.truncated).toBe(true);
  });

  test('分段读取中段/尾部偏移正确', () => {
    const r = readFile({ filePath: bigPath, offset: totalLines - 1, limit: 2 });
    expect(r.lineCount).toBe(2);
    expect(r.offset).toBe(totalLines - 1);
  });

  test('小文件（<10MiB）正常整读（回归）', () => {
    const smallPath = join(dir, 'small.txt');
    writeFileSync(smallPath, 'a\nb\nc\n');
    const r = readFile({ filePath: smallPath });
    expect(r.content.split('\n').filter(Boolean)).toHaveLength(3);
    expect(r.truncated).toBe(false);
  });

  // 2026-10-31：行分页挡不住"超长单行"（压缩 JS / 单行 JSON）⇒ 单次请求可到百万 tokens。
  // 真机：pdca_* 请求达 1.79M tokens（provider 上限 1.05M）⇒ 400 后才压缩。
  test('超长单行（300k 字符）⇒ 字符闸截断 + 可操作提示', () => {
    const oneLinePath = join(dir, 'one-line.min.js');
    writeFileSync(oneLinePath, 'x'.repeat(300_000));

    const r = readFile({ filePath: oneLinePath });

    expect(r.truncated).toBe(true);
    expect(r.content).toContain('输出已截断');
    expect(r.content).toContain('offset/limit 按行分页');
    // head(140k) + 提示 + tail(60k) ⇒ 略高于 200k，但远小于原文 300k
    expect(r.content.length).toBeLessThan(210_000);
    expect(r.content.startsWith('x')).toBe(true);
    expect(r.content.endsWith('x')).toBe(true);
  });

  test('多行文件在字符闸内不受影响（回归）', () => {
    const manyLinesPath = join(dir, 'few-lines.txt');
    writeFileSync(
      manyLinesPath,
      Array.from({ length: 120 }, () => 'y'.repeat(80)).join('\n')
    );

    const r = readFile({ filePath: manyLinesPath });

    expect(r.truncated).toBe(false);
    expect(r.content).not.toContain('输出已截断');
  });
});

/**
 * INV-EC-O2（2026-11-30）：路径不存在必须**结构化归因**。
 *
 * 只读取证：27 条 `文件不存在` 结果的 `isError` 均为 false —— 语义上正确（事实性回答），
 * 但缺少结构化字段 ⇒ 审计无法区分「模型在猜路径」与「工具故障」。
 * 断言两点：① 写入 `failureKind='not_found'`；② **不得**升级 `isError`
 *（升级会让模型按 TE08「工具返回错误必须停止链路」停机，而正确动作是换路径）。
 */
describe('FileReadTool — 不存在路径的结构化归因（INV-EC-O2）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fileread-missing-'));

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('文件不存在 ⇒ failureKind=not_found，且 isError 不升级', async () => {
    const tool = new FileReadTool();
    const res = await tool.execute(
      { file_path: join(dir, 'no-such-file.md') },
      {
        sessionId: 'inv-ec-o2',
        options: { cwd: dir },
      } as unknown as ToolUseContext
    );

    expect(res.failureKind).toBe('not_found');
    // `isError` 不在工具契约类型上（协议层字段），运行期缺省即"非错误" ⇒ 用结构化断言守"不升级"。
    expect((res as unknown as { isError?: boolean }).isError ?? false).toBe(
      false
    );
    expect(String(res.data)).toContain('不存在');
  });

  // P1-3（2026-12-08）：真机 `file_read app/src/**/RunLogger.ts` 只会得到"目录不存在"，
  // 模型据此误判源码缺失 ⇒ 明确指向 glob 工具。
  test('路径含通配符 ⇒ 提示改用 glob（不猜路径）', async () => {
    const tool = new FileReadTool();
    const res = await tool.execute(
      { file_path: join(dir, 'src', '**', 'RunLogger.ts') },
      {
        sessionId: 'p1-3',
        options: { cwd: dir },
      } as unknown as ToolUseContext
    );
    expect(res.failureKind).toBe('not_found');
    expect(String(res.data)).toContain('glob');
    expect(String(res.data)).toContain('通配符');
  });
});
