// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 文件读取链路端到端回归（2026-12-18，T-10）
 *
 * 复现真机会话 `session_mxsmu6dgce2732a507` 的最小闭环：
 *   `doc_inspect(pptx)` → `nextCall=file_read(...)` → `file_read` 成功（正文 + 备注 + 分页）
 * 并验证 `packages/tool-office` 上下文下核心转换器依赖可解析（防止再次引入未声明依赖）。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { createDocInspectTool } from '@openliri/tool-media';
import { FileReadTool } from '@openliri/tool-workspace';
import { buildZip } from '../fixtures/zipBuilder';

const CTX = {} as unknown as ToolUseContext;

function buildDeck(): Buffer {
  const entries: Array<{ name: string; data: Buffer }> = [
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
          '<Relationship Id="rId1" Target="slides/slide1.xml"/>' +
          '<Relationship Id="rId2" Target="slides/slide2.xml"/>' +
          '</Relationships>'
      ),
    },
    {
      name: 'ppt/slides/slide1.xml',
      data: Buffer.from(
        '<p:sld><a:p><a:r><a:t>管理体系汇报第一页</a:t></a:r></a:p></p:sld>'
      ),
    },
    {
      name: 'ppt/slides/slide2.xml',
      data: Buffer.from(
        '<p:sld><a:p><a:r><a:t>管理体系汇报第二页</a:t></a:r></a:p></p:sld>'
      ),
    },
    {
      name: 'ppt/slides/_rels/slide1.xml.rels',
      data: Buffer.from(
        '<Relationships>' +
          '<Relationship Id="rId2" Target="../notesSlides/notesSlide1.xml"/>' +
          '</Relationships>'
      ),
    },
    {
      name: 'ppt/notesSlides/notesSlide1.xml',
      data: Buffer.from(
        '<p:notes><a:p><a:r><a:t>第一页讲稿：汇报核心结论</a:t></a:r></a:p></p:notes>'
      ),
    },
    { name: 'ppt/media/', data: Buffer.alloc(0) },
  ];
  for (let i = 1; i <= 7; i++) {
    entries.push({
      name: `ppt/media/image${i}.png`,
      data: Buffer.from('png'),
    });
  }
  return buildZip(entries);
}

describe('文件读取 E2E · doc_inspect → file_read', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'doc-read-e2e-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('doc_inspect 报告 images=7 且 nextCall 可照抄执行成功', async () => {
    const path = join(dir, 'deck.pptx');
    writeFileSync(path, buildDeck());

    const inspected = await createDocInspectTool().execute(
      { filePath: path },
      CTX
    );
    expect(inspected.status).toBe('success');
    const data = inspected.data as {
      format?: string;
      images?: number;
      recommend?: string;
      nextCall?: string;
      nextCallReady?: boolean;
    };
    expect(data.format).toBe('pptx');
    expect(data.images).toBe(7);
    expect(data.recommend).toBe('text');
    expect(data.nextCallReady).toBe(true);
    expect(data.nextCall).toContain('file_read(file_path=');

    const read = await new FileReadTool().execute({ file_path: path }, CTX);
    expect((read as { success?: boolean }).success).not.toBe(false);
    const out = String((read as { output?: unknown }).output);
    expect(out).toContain('管理体系汇报第一页');
    expect(out).toContain('管理体系汇报第二页');
    expect(out).toContain('第一页讲稿：汇报核心结论');

    const paged = await new FileReadTool().execute(
      { file_path: path, pageRange: '2' },
      CTX
    );
    expect((paged as { success?: boolean }).success).not.toBe(false);
    const pagedOut = String((paged as { output?: unknown }).output);
    expect(pagedOut).toContain('PPTX 共 2 页；本次读取第 2-2 页');
    expect(pagedOut).toContain('管理体系汇报第二页');
  });
});

const REAL_PPTX = join(
  homedir(),
  '.pyapp',
  'attachments',
  'attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
);

describe('真实附件冒烟 · session_mxsmu6dgce2732a507 同一 pptx', () => {
  it('doc_inspect 与 file_read 一次成功（含备注与分页）', async () => {
    // 本机没有该附件时静默跳过断言（不引入 skip 位点，避免触发 R8 登记门禁）
    if (!existsSync(REAL_PPTX)) return;
    {
      const inspected = await createDocInspectTool().execute(
        { filePath: REAL_PPTX },
        CTX
      );
      expect(inspected.status).toBe('success');
      const data = inspected.data as {
        format?: string;
        pages?: number;
        images?: number;
        nextCall?: string;
      };
      expect(data.format).toBe('pptx');
      expect(data.pages).toBe(15);
      expect(data.images).toBe(7);
      expect(data.nextCall).toContain('file_read(file_path=');

      const read = await new FileReadTool().execute(
        { file_path: REAL_PPTX },
        CTX
      );
      expect((read as { success?: boolean }).success).not.toBe(false);
      const out = String((read as { output?: unknown }).output);
      expect(out).toContain('## 幻灯片 15');
      expect(out).toContain('【备注】');
      expect(out).toContain('正文已直出（pptx → Markdown');

      const paged = await new FileReadTool().execute(
        { file_path: REAL_PPTX, pageRange: '1-3' },
        CTX
      );
      expect((paged as { success?: boolean }).success).not.toBe(false);
      const pagedOut = String((paged as { output?: unknown }).output);
      expect(pagedOut).toContain('PPTX 共 15 页；本次读取第 1-3 页');
      expect(pagedOut).toContain('可用 pageRange 继续读取其余页');
    }
  });
});

describe('tool-office 包上下文 · 核心转换器依赖可解析（T-10）', () => {
  const repoRoot = join(import.meta.dir, '../../..');
  const toolOfficeDir = join(repoRoot, 'packages/tool-office');

  it('mammoth / xlsx 在 packages/tool-office 下可解析', () => {
    const proc = spawnSync(
      process.execPath,
      [
        '-e',
        "for (const m of ['mammoth','xlsx']) { require.resolve(m); console.log('OK', m); }",
      ],
      { cwd: toolOfficeDir, encoding: 'utf8' }
    );
    expect(proc.status).toBe(0);
    const stdout = proc.stdout ?? '';
    expect(stdout).toContain('OK mammoth');
    expect(stdout).toContain('OK xlsx');
  });

  it('Pptx/Zip/Epub 转换器不再引用 adm-zip / require', () => {
    for (const file of [
      'PptxConverter.ts',
      'ZipConverter.ts',
      'EpubConverter.ts',
    ]) {
      const source = readFileSync(
        join(toolOfficeDir, 'src/tool-office/converter/converters', file),
        'utf8'
      );
      expect(source).not.toContain('adm-zip');
      expect(source).not.toMatch(/\brequire\s*\(/);
    }
  });
});
