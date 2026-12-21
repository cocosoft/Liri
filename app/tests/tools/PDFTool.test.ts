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
 * P4b：`PDFTool` 的两个未实现分支必须 **fail-closed**（2026-10-16）
 *
 * 背景（P4a 评估 §2.2(3)）：`extract` / `info` 依赖**未安装**的 `pdf-parse`，而原实现返回
 * `success: true` + 占位文本（`text: '[PDF text extraction requires a PDF parsing library]'`）
 * 或 `pages: 'unknown'` —— 属**假成功**（`coding-standards.md` CS04 零容忍：模型会把占位符
 * 当成真实抽取结果）。接线 `pdf` 的前提就是先收口这两处。
 *
 * 本用例把"三不"钉死（可真机复现、不写盘、不依赖外部库）：
 *   ① `extract` ⇒ `success:false` 且给出可用替代工具；
 *   ② `info`   ⇒ `success:false`（不再返回 `pages: 'unknown'`）；
 *   ③ `generate` 路径**未被误伤**（其错误与 `pdf-parse` 无关 ⇒ 证明收口只落在两个桩分支上）。
 *
 * ⚠️ 刻意**不**调用真实 `generate`（它会往全局输出目录写盘）—— 用"无参数调用 generate"的
 * 校验分支即可证明路由正确（CS03：不为测试方便而制造副作用）。
 */

import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFTool, wrapTextForPdf } from '@openliri/tool-office';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';

const CTX = {} as never;

describe('P4b：PDFTool extract/info fail-closed（原为假成功）', () => {
  const tool = new PDFTool();

  it('extract ⇒ success:false，并指向 media_pdf_extract / file_read（不再返回占位文本）', async () => {
    const r = await tool.execute(
      { action: 'extract', filepath: '/tmp/does-not-matter.pdf' },
      CTX
    );
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain('media_pdf_extract');
    // 反向自证：占位文本不再出现在输出里
    expect(JSON.stringify(r)).not.toContain('requires a PDF parsing library]');
  });

  it('info ⇒ success:false（不再伪造 pages/title 为 unknown）', async () => {
    const r = await tool.execute(
      { action: 'info', filepath: '/tmp/does-not-matter.pdf' },
      CTX
    );
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).not.toContain('unknown');
  });

  it('info 缺 filepath ⇒ 仍优先归因能力缺失（env_unavailable，不误导为补参数即可）', async () => {
    const r = await tool.execute({ action: 'info' }, CTX);
    expect(r.success).toBe(false);
    expect(r.failureKind).toBe('env_unavailable');
    expect(String(r.error)).toContain('file_read');
    expect(String(r.error)).not.toContain('filepath is required');
  });

  it('extract 缺 filepath ⇒ 仍优先归因能力缺失（env_unavailable）', async () => {
    const r = await tool.execute({ action: 'extract' }, CTX);
    expect(r.success).toBe(false);
    expect(r.failureKind).toBe('env_unavailable');
    expect(String(r.error)).not.toContain('filepath is required');
  });

  it('generate 路径未被误伤（其报错与 pdf-parse 无关）', async () => {
    const r = await tool.execute({ action: 'generate' }, CTX);
    expect(r.success).toBe(false); // 缺 title/content ⇒ 校验失败
    expect(String(r.error)).not.toContain('pdf-parse');
  });
});

describe('PDFTool generate · 长行折行不截断', () => {
  let dir = '';
  const prevHome = process.env.LIRI_HOME;
  const prevUserDataDir = process.env.LIRI_DATA_DIR;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'pdf-wrap-'));
    process.env.LIRI_HOME = dir;
    // 避免用户级 data dir 覆盖影响 resolveOutputDir；测试结束恢复
    delete process.env.LIRI_DATA_DIR;
  });

  afterAll(() => {
    if (prevHome === undefined) delete process.env.LIRI_HOME;
    else process.env.LIRI_HOME = prevHome;
    if (prevUserDataDir === undefined) delete process.env.LIRI_DATA_DIR;
    else process.env.LIRI_DATA_DIR = prevUserDataDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it('wrapTextForPdf：按全角/半角宽度折行且保留全部字符', () => {
    const ascii = 'A'.repeat(120) + '_TAIL_MARKER';
    const asciiLines = wrapTextForPdf(ascii, 40);
    expect(asciiLines.length).toBeGreaterThan(1);
    expect(asciiLines.join('')).toBe(ascii);
    expect(asciiLines.every((line) => line.length <= 40)).toBe(true);

    const cjk = '中文'.repeat(40) + '结尾';
    const cjkLines = wrapTextForPdf(cjk, 40);
    expect(cjkLines.join('')).toBe(cjk);
    // 全角按 2 单位计：每行最多 20 个汉字（或 40 单位）
    expect(
      cjkLines.every((line) => wrapTextForPdf(line, 40).length === 1)
    ).toBe(true);
    expect(cjkLines.length).toBeGreaterThan(1);
  });

  it('长行生成 PDF 后回读包含结尾（不再截断为 45 字）', async () => {
    const tool = new PDFTool();
    const longLine = 'Start_' + 'A'.repeat(120) + '_TAIL_MARKER';
    const r = await tool.execute(
      {
        action: 'generate',
        title: 'Long line wrap test',
        content: `# Heading\n${longLine}\nShort line`,
        filename: 'pdf-wrap-test.pdf',
      },
      CTX
    );
    expect(r.success).toBe(true);
    expect(r.output).toContain('~/.pyapp/output/');
    expect(r.output).toContain('write_project_file');
    const filePath = (r.data as { filePath: string }).filePath;
    expect(filePath.startsWith(dir)).toBe(true);

    const extracted = await extractDocument(filePath);
    const normalized = extracted.text.replace(/\s+/g, '');
    // 折行插入的换行去掉后应完整保留整行原文（含 120 个 A 与结尾标记）
    expect(normalized).toContain(longLine);
    expect(extracted.text).toContain('Short line');
    expect(extracted.text).not.toContain('…');
  });

  it('中文 PDF 子集化嵌入字体：体积显著下降且回读完整', async () => {
    const tool = new PDFTool();
    const r = await tool.execute(
      {
        action: 'generate',
        title: '中文标题',
        content: '# 测试\n\n中文正文内容重复中文正文内容',
        filename: 'pdf-subset-test.pdf',
      },
      CTX
    );
    if (!r.success) {
      expect(r.failureKind).toBe('env_unavailable');
      return;
    }
    const data = r.data as { filePath: string; sizeBytes: number };
    // 此前整份嵌入 simhei.ttf（压缩后约 5MB）；子集化后应远小于 1MB
    expect(data.sizeBytes).toBeLessThan(1024 * 1024);
    const extracted = await extractDocument(data.filePath);
    expect(extracted.text).toContain('中文标题');
    expect(extracted.text).toContain('中文正文内容重复中文正文内容');
  });

  it('Markdown 表格渲染为网格文本，不再输出原始竖线与分隔行（2026-12-21）', async () => {
    const tool = new PDFTool();
    const r = await tool.execute(
      {
        action: 'generate',
        title: '表格 PDF 测试',
        content:
          '# 销售汇总\n\n说明段落\n\n' +
          '| 区域 | Q1 | Q2 |\n|:---|---:|---:|\n| 华东 | 100 | 200 |\n| 华南 | 150 | 180 |\n\n尾巴标记',
        filename: 'pdf-table-test.pdf',
        language: 'zh-CN',
      },
      CTX
    );
    if (!r.success && r.failureKind === 'env_unavailable') return;
    expect(r.success).toBe(true);
    const filePath = (r.data as { filePath: string }).filePath;
    const extracted = await extractDocument(filePath);
    for (const expected of [
      '区域',
      'Q1',
      '华东',
      '100',
      '华南',
      '180',
      '尾巴标记',
    ]) {
      expect(extracted.text).toContain(expected);
    }
    // 原始 Markdown 表格语法（| 与 :--- 分隔）不再出现在 PDF 文本中
    expect(extracted.text).not.toContain('|');
    expect(extracted.text).not.toContain(':---');
  });

  it('Markdown 代码块与行内标记渲染为可读文本（不输出 ``` 与 ** 源码）', async () => {
    const tool = new PDFTool();
    const r = await tool.execute(
      {
        action: 'generate',
        title: '代码块测试',
        content:
          '# 标题\n\n正文 **加粗** 与 `inline` 标记\n\n```python\ndef hello():\n    print("hi")\n```',
        filename: 'pdf-code-test.pdf',
        language: 'zh-CN',
      },
      CTX
    );
    if (!r.success && r.failureKind === 'env_unavailable') return;
    expect(r.success).toBe(true);
    const filePath = (r.data as { filePath: string }).filePath;
    const extracted = await extractDocument(filePath);
    expect(extracted.text).toContain('标题');
    expect(extracted.text).toContain('正文');
    expect(extracted.text).toContain('加粗');
    expect(extracted.text).toContain('def hello():');
    expect(extracted.text).toContain('print("hi")');
    expect(extracted.text).not.toContain('```');
    expect(extracted.text).not.toContain('**加粗**');
  });

  it('非 BMP 字符（emoji / CJK 扩展 B）生成后可正确回读（含标题）', async () => {
    const tool = new PDFTool();
    const r = await tool.execute(
      {
        action: 'generate',
        title: '标题😀',
        content: '# 代理对测试\n\nEmoji 😀 与扩展B 𠀀 结尾',
        filename: 'pdf-nonbmp-test.pdf',
      },
      CTX
    );
    if (!r.success) {
      // 非 BMP 内容必须走嵌入字体路径；无可用字体（如精简 CI 环境）时只能跳过
      expect(r.failureKind).toBe('env_unavailable');
      return;
    }
    const filePath = (r.data as { filePath: string }).filePath;
    const extracted = await extractDocument(filePath);
    expect(extracted.text).toContain('标题😀');
    expect(extracted.text).toContain('Emoji 😀 与扩展B 𠀀 结尾');
  });
});
