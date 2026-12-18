// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-13（方案 §8 第 7 步）：`file_read` 的**通道纠偏**。
 *
 * 现场（真机 `session_mxl03n6qe60e9a2e90`）：读 PDF 时模型改去写 py 脚本、图片/OFD 类
 * 文件被当文本读成乱码 —— 根因不是能力缺失，而是 `file_read` 没有告诉模型「该走哪条通道」。
 *
 * 判据（INV-EC-A4）：提示里的下一次调用必须**可照抄执行** —— 工具名与参数名照抄各自工具
 * 的真实声明（`image_analysis(action|inputPath)`、`media_info(filePath)`、
 * `doc_inspect(filePath)`、`file_convert(file_path|target_format)`、
 * `media_pdf_extract(input|mode|allowCloudUpload)`）。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import {
  FileReadTool,
  emptyConversionHint,
  resolveFileReadChannelHint,
} from '@openliri/tool-workspace';

const CTX = {} as unknown as ToolUseContext;

describe('file_read 纠偏 · 图片', () => {
  it('图片 ⇒ 指向 image_analysis（ocr / vision）与 media_info', () => {
    const hint = resolveFileReadChannelHint('.png', 'C:/work/扫描页 1.png');
    expect(hint?.channel).toBe('image');
    expect(hint?.message).toContain('image_analysis(action="ocr"');
    expect(hint?.message).toContain('image_analysis(action="vision"');
    expect(hint?.message).toContain('media_info(filePath=');
    // 路径按 JSON 引用（含空格也能直接粘进下一次调用）
    expect(hint?.message).toContain('"C:/work/扫描页 1.png"');
  });

  it('svg 是文本格式 ⇒ 不纠偏（仍按文本读）', () => {
    expect(resolveFileReadChannelHint('.svg', 'a.svg')).toBeNull();
  });
});

describe('file_read 纠偏 · 无文本层格式', () => {
  it('wps / doc / ppt / et / dps ⇒ 指向 doc_inspect + file_convert', () => {
    for (const ext of ['.wps', '.doc', '.ppt', '.et', '.dps']) {
      const hint = resolveFileReadChannelHint(ext, `/tmp/a${ext}`);
      expect(hint?.channel).toBe('no-text-layer');
      expect(hint?.message).toContain('doc_inspect(filePath=');
      expect(hint?.message).toContain('file_convert(file_path=');
      expect(hint?.message).toContain('target_format="md"');
    }
  });

  it('pdf / docx / xlsx / pptx / ofd / txt 走既有路径（不纠偏）', () => {
    for (const ext of [
      '.pdf',
      '.docx',
      '.xlsx',
      '.xls',
      '.pptx',
      '.ofd',
      '.txt',
    ]) {
      expect(resolveFileReadChannelHint(ext, `/tmp/a${ext}`)).toBeNull();
    }
  });
});

describe('file_read 纠偏 · 转换结果为空（扫描件）', () => {
  it('PDF：给出 doc_inspect + 逐页 OCR + 云端视觉三条可照抄入口', () => {
    const msg = emptyConversionHint('.pdf', 'C:/work/白皮书.pdf');
    expect(msg).toContain('doc_inspect(filePath="C:/work/白皮书.pdf")');
    expect(msg).toContain(
      'media_pdf_extract(input="C:/work/白皮书.pdf", mode="auto")'
    );
    expect(msg).toContain('allowCloudUpload=true');
  });

  it('非 PDF：只给 doc_inspect（进程内无渲染器，不谎报 OCR 路径）', () => {
    const msg = emptyConversionHint('.pptx', 'C:/work/幻灯片.pptx');
    expect(msg).toContain('doc_inspect(filePath=');
    expect(msg).not.toContain('media_pdf_extract');
  });
});

describe('file_read 纠偏 · 接线（工具真实返回）', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'file-read-hints-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('读取 .wps ⇒ 失败并带可照抄的 doc_inspect 调用', async () => {
    const path = join(dir, 'legacy.wps');
    writeFileSync(
      path,
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    );

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('doc_inspect(filePath=');
  });

  it('读取 .png ⇒ 失败并指向 image_analysis（不再返回"元数据"充当内容）', async () => {
    const path = join(dir, 'page.png');
    writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('image_analysis(action="ocr"');
  });
});
