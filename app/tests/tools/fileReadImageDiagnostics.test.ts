// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P2-5（2026-12-19，参考 DSH `read-image.ts` 错误分型）：`file_read` 图片读取失败时的
 * 精确诊断（扩展名不支持的格式 / 扩展名与实际内容不符 / 内容损坏）与可照抄下一步。
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { FileReadTool } from '@openliri/tool-workspace';

const CTX = {} as unknown as ToolUseContext;

function errorText(result: unknown): string {
  const r = result as {
    error?: unknown;
    data?: unknown;
    content?: unknown;
  };
  if (typeof r.error === 'string') return r.error;
  if (typeof r.data === 'string') return r.data;
  return JSON.stringify(r.content ?? '');
}

describe('file_read · 图片读取失败诊断（P2-5）', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'file-read-image-diag-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('扩展名声明 .png 但内容损坏/非图片 ⇒ 指明内容不可识别 + 可照抄下一步', async () => {
    const path = join(dir, 'broken.png');
    writeFileSync(path, Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const result = await new FileReadTool().execute({ file_path: path }, CTX);

    expect((result as { success?: boolean }).success).toBe(false);
    const msg = errorText(result);
    expect(msg).toContain('无法将图片');
    expect(msg).toContain('不是可识别的 PNG/JPEG/WebP/GIF');
    expect(msg).toContain('image_analysis(action="vision"');
    expect(
      String((result as { metadata?: { hint?: string } }).metadata?.hint)
    ).toContain('不要用脚本');
  });

  it('扩展名 .png 但实际内容是 BMP ⇒ 指明格式不符', async () => {
    const path = join(dir, 'actually-bmp.png');
    writeFileSync(path, Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00]));

    const result = await new FileReadTool().execute({ file_path: path }, CTX);

    expect((result as { success?: boolean }).success).toBe(false);
    const msg = errorText(result);
    expect(msg).toContain('实际是 BMP');
    expect(msg).toContain('PNG/JPEG/WebP/GIF');
  });

  it('不支持的图片扩展名 .bmp ⇒ 提示转换为受支持格式', async () => {
    const path = join(dir, 'photo.bmp');
    writeFileSync(path, Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00]));

    const result = await new FileReadTool().execute({ file_path: path }, CTX);

    expect((result as { success?: boolean }).success).toBe(false);
    const msg = errorText(result);
    expect(msg).toContain('扩展名 .bmp 不在工具结果图片支持集');
    expect(msg).toContain('media_info(filePath=');
  });
});
