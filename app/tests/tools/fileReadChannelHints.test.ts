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

/** 最小 PNG 头（魔数 + IHDR 宽高）——满足魔数识别与 ImageSecurity 尺寸检查 */
function minimalPng(width = 1, height = 1): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

/** 最小 JPEG：SOI + 空 DQT 段 + SOF（C0 基线 / C2 渐进） */
function minimalJpeg(width = 3, height = 2, sofMarker = 0xc0): Buffer {
  const buf = Buffer.alloc(17);
  buf.writeUInt8(0xff, 0);
  buf.writeUInt8(0xd8, 1);
  buf.writeUInt8(0xff, 2);
  buf.writeUInt8(0xdb, 3);
  buf.writeUInt16BE(4, 4);
  buf.writeUInt8(0xff, 8);
  buf.writeUInt8(sofMarker, 9);
  buf.writeUInt16BE(17, 10);
  buf.writeUInt8(8, 12);
  buf.writeUInt16BE(height, 13);
  buf.writeUInt16BE(width, 15);
  return buf;
}

/** 最小 WebP（VP8X 扩展块，含画布宽高） */
function minimalWebp(width = 1, height = 1): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

/** 最小 WebP（VP8L 无损块，宽高以 14bit 减一存放） */
function minimalWebpLossless(width = 1, height = 1): Buffer {
  const buf = Buffer.alloc(25);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(17, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8L', 12, 'ascii');
  buf.writeUInt32LE(5, 16);
  buf.writeUInt8(0x2f, 20);
  const bits = (width - 1) | ((height - 1) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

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
  it('PDF：给出 doc_inspect + 渲染看图 + 逐页 OCR + 云端视觉可照抄入口', () => {
    const msg = emptyConversionHint('.pdf', 'C:/work/白皮书.pdf');
    expect(msg).toContain('doc_inspect(filePath="C:/work/白皮书.pdf")');
    expect(msg).toContain(
      'document_render(file_path="C:/work/白皮书.pdf", attachToContext=true)'
    );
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

  it('读取 .png ⇒ 作为工具结果图片块返回（参考 DSH read_image，不再只报“读不了”）', async () => {
    const path = join(dir, 'page.png');
    writeFileSync(path, minimalPng(2, 3));

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect(result.error).toBeUndefined();
    expect(result.images).toHaveLength(1);
    expect(result.images?.[0]?.mimeType).toBe('image/png');
    expect(String(result.data)).toContain('已读取图片');
    expect(String(result.data)).toContain('2x3');
    // 非视觉模型/协议回落时的提示路径必须是受管持久路径（image_analysis 可读）
    expect(String(result.data)).toContain('image_analysis(inputPath=');
  });

  it('无扩展名 PNG ⇒ 按魔数识别并返回图片块（参考 DSH 扩展名无关嗅探）', async () => {
    const path = join(dir, 'scan-page');
    writeFileSync(path, minimalPng(1, 1));

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect(result.error).toBeUndefined();
    expect(result.images?.[0]?.mimeType).toBe('image/png');
    expect(String(result.data)).toContain('已读取图片');
  });

  it('GIF（DSH read_image 支持集）⇒ 按魔数识别并返回图片块', async () => {
    const path = join(dir, 'anim.gif');
    // GIF89a + 1x1 逻辑屏幕尺寸
    writeFileSync(
      path,
      Buffer.from([
        0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00,
        0x00,
      ])
    );

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect(result.error).toBeUndefined();
    expect(result.images?.[0]?.mimeType).toBe('image/gif');
    expect(String(result.data)).toContain('已读取图片');
  });

  it('JPEG（SOI + 任意 marker，如 DQT）⇒ 按魔数识别并解析出尺寸', async () => {
    const path = join(dir, 'quant.jpg');
    writeFileSync(path, minimalJpeg(3, 2));

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect(result.error).toBeUndefined();
    expect(result.images?.[0]?.mimeType).toBe('image/jpeg');
    expect(String(result.data)).toContain('3x2');
  });

  it('渐进式 JPEG（SOF2）⇒ 尺寸解析同样生效（不只看 SOF0）', async () => {
    const path = join(dir, 'progressive.jpg');
    writeFileSync(path, minimalJpeg(640, 480, 0xc2));

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect(result.error).toBeUndefined();
    expect(String(result.data)).toContain('640x480');
  });

  it('RIFF....WEBP（VP8X）⇒ 识别为 image/webp 并解析尺寸；仅 RIFF（如 WAV）不得误判为图片', async () => {
    const webp = join(dir, 'ok.webp');
    writeFileSync(webp, minimalWebp(4, 5));
    const ok = await new FileReadTool().execute({ file_path: webp }, CTX);
    expect(ok.error).toBeUndefined();
    expect(ok.images?.[0]?.mimeType).toBe('image/webp');
    expect(String(ok.data)).toContain('4x5');

    const wavNamedWebp = join(dir, 'fake.webp');
    writeFileSync(
      wavNamedWebp,
      Buffer.from('RIFF\x00\x00\x00\x00WAVE', 'latin1')
    );
    const rejected = await new FileReadTool().execute(
      { file_path: wavNamedWebp },
      CTX
    );
    expect(rejected.error).toBeTruthy();
    expect(rejected.images).toBeUndefined();
  });

  it('WebP 无损（VP8L）⇒ 尺寸解析生效', async () => {
    const path = join(dir, 'lossless.webp');
    writeFileSync(path, minimalWebpLossless(16, 9));

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect(result.error).toBeUndefined();
    expect(String(result.data)).toContain('16x9');
  });

  it('超尺寸图片（>8192 单边）⇒ 读取前拦截并给出可行动错误（参考 DSH 尺寸闸）', async () => {
    const path = join(dir, 'huge.png');
    writeFileSync(path, minimalPng(9000, 9000));

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect(result.success).toBe(false);
    expect(result.images).toBeUndefined();
    expect(String(result.error)).toContain('未通过安全检查');
    expect(String(result.error)).toContain('不要直接重试');
  });
});
