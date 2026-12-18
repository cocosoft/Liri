// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `file_read` / `file_convert` 接入统一文档读取服务回归（2026-12-18，T-03）
 *
 * 真机证据（`session_mxsmu6dgce2732a507`）：`doc_inspect(.pptx)` 成功并建议 `file_read`，
 * 但 `file_read` 走旧 ConverterEngine（PptxConverter 缺 adm-zip）5/5 失败。
 * 本组用例用合成容器直接打工具入口，验证：
 * - pptx/ofd 直读成功（按内容检测，改名 `.bin` 也能识别）；
 * - `page` / `pageRange` 支持 PDF/PPTX/OFD（不再限定 PDF）；
 * - 续读 / 直出提示进入模型可见载荷（`output`/`data`），不只在 `newMessages`；
 * - `file_convert(md)` 走同一服务，并把取回指引并入返回正文。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { FileReadTool } from '@openliri/tool-workspace';
import { FileConvertTool } from '@openliri/tool-office';
import { buildZip } from '../fixtures/zipBuilder';

const CTX = {} as unknown as ToolUseContext;

function buildPptx(): Buffer {
  return buildZip([
    {
      name: 'ppt/presentation.xml',
      data: Buffer.from(
        '<p:presentation><p:sldIdLst>' +
          '<p:sldId id="256" r:id="rId1"/>' +
          '<p:sldId id="257" r:id="rId2"/>' +
          '</p:sldIdLst></p:presentation>'
      ),
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: Buffer.from(
        '<Relationships>' +
          '<Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/>' +
          '<Relationship Id="rId2" Type="slide" Target="slides/slide2.xml"/>' +
          '</Relationships>'
      ),
    },
    {
      name: 'ppt/slides/slide1.xml',
      data: Buffer.from(
        '<p:sld><a:p><a:r><a:t>第一页标题</a:t></a:r></a:p></p:sld>'
      ),
    },
    {
      name: 'ppt/slides/slide2.xml',
      data: Buffer.from(
        '<p:sld><a:p><a:r><a:t>第二页标题</a:t></a:r></a:p></p:sld>'
      ),
    },
    {
      name: 'ppt/slides/_rels/slide1.xml.rels',
      data: Buffer.from(
        '<Relationships>' +
          '<Relationship Id="rId2" Type="notesSlide" Target="../notesSlides/notesSlide1.xml"/>' +
          '</Relationships>'
      ),
    },
    {
      name: 'ppt/notesSlides/notesSlide1.xml',
      data: Buffer.from(
        '<p:notes><a:p><a:r><a:t>第一页备注内容</a:t></a:r></a:p></p:notes>'
      ),
    },
  ]);
}

function buildOfd(): Buffer {
  return buildZip([
    {
      name: 'Doc_0/Pages/Page_0/Content.xml',
      data: Buffer.from(
        '<ofd:Page><ofd:Content><ofd:TextCode>版式页文本</ofd:TextCode></ofd:Content></ofd:Page>'
      ),
    },
  ]);
}

describe('file_read · 文档统一读取服务', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'file-read-doc-service-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('pptx 直读成功（正文 + 直出提示），不再走旧转换器', async () => {
    const path = join(dir, 'demo.pptx');
    writeFileSync(path, buildPptx());

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect((result as { success?: boolean }).success).not.toBe(false);
    const out = String((result as { output?: unknown }).output);
    expect(out).toContain('第一页标题');
    expect(out).toContain('第二页标题');
    expect(out).toContain('正文已直出（pptx → Markdown');
    expect(out).toContain('含演讲者备注');
    expect(out).toContain('【备注】');
    expect(out).toContain('第一页备注内容');
  });

  it('pptx 按页读取时同时带出该页备注', async () => {
    const path = join(dir, 'paged-notes.pptx');
    writeFileSync(path, buildPptx());

    const result = await new FileReadTool().execute(
      { file_path: path, pageRange: '1' },
      CTX
    );
    expect((result as { success?: boolean }).success).not.toBe(false);
    const out = String((result as { output?: unknown }).output);
    expect(out).toContain('第一页标题');
    expect(out).toContain('[第 1 页备注]');
    expect(out).toContain('第一页备注内容');
  });

  it('改名 .bin 的 pptx 按内容识别后仍可读', async () => {
    const path = join(dir, 'renamed.bin');
    writeFileSync(path, buildPptx());

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect((result as { success?: boolean }).success).not.toBe(false);
    const out = String((result as { output?: unknown }).output);
    expect(out).toContain('第一页标题');
  });

  it('ofd 不再被当作无文本层拒绝，可按页读取', async () => {
    const path = join(dir, 'demo.ofd');
    writeFileSync(path, buildOfd());

    const result = await new FileReadTool().execute(
      { file_path: path, pageRange: '1' },
      CTX
    );
    expect((result as { success?: boolean }).success).not.toBe(false);
    const out = String((result as { output?: unknown }).output);
    expect(out).toContain('OFD 共 1 页');
    expect(out).toContain('版式页文本');
  });

  it('pptx 支持 pageRange 分页（仅返回所选页）', async () => {
    const path = join(dir, 'pages.pptx');
    writeFileSync(path, buildPptx());

    const result = await new FileReadTool().execute(
      { file_path: path, pageRange: '2' },
      CTX
    );
    expect((result as { success?: boolean }).success).not.toBe(false);
    const out = String((result as { output?: unknown }).output);
    expect(out).toContain('PPTX 共 2 页；本次读取第 2-2 页');
    expect(out).toContain('第二页标题');
    expect(out).not.toContain('第一页标题');
  });

  it('文本文件分段读取的续读提示进入模型可见载荷', async () => {
    const path = join(dir, 'notes.txt');
    writeFileSync(path, '一\n二\n三\n四\n五');

    const result = await new FileReadTool().execute(
      { file_path: path, offset: 2, limit: 2 },
      CTX
    );
    expect((result as { success?: boolean }).success).not.toBe(false);
    const out = String(
      (result as { data?: unknown }).data ??
        (result as { output?: unknown }).output
    );
    expect(out).toContain('共 5 行，本次返回第 2-3 行');
    expect(out).toContain('offset=4');
  });

  it('file_convert(md) 走同一服务，取回指引并入返回正文', async () => {
    const path = join(dir, 'convert.pptx');
    writeFileSync(path, buildPptx());

    const result = await new FileConvertTool().execute(
      { file_path: path, target_format: 'md' },
      CTX
    );
    expect((result as { success?: boolean }).success).not.toBe(false);
    const out = String((result as { output?: unknown }).output);
    expect(out).toContain('第一页标题');
    expect(out).toContain('[file_convert] 转换完成');
  });
});
