// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `file_read` 未知二进制 / 损坏容器出口回归（2026-12-18，T-09 / R-4）
 *
 * 目标：未识别的二进制文件不再按 UTF-8 读成乱码；损坏文档返回结构化错误 + 可行动 hint，
 * 且文案不含端用户无法照做的 `npm install`。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { FileReadTool } from '@openliri/tool-workspace';
import { buildZip } from '../fixtures/zipBuilder';

const CTX = {} as unknown as ToolUseContext;

describe('file_read · 未知二进制与损坏容器（T-09）', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'file-read-binary-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('未识别的二进制文件 ⇒ 结构化拒绝，不返回 UTF-8 乱码', async () => {
    const path = join(dir, 'mystery.dat');
    writeFileSync(
      path,
      Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00, 0x42])
    );

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect((result as { success?: boolean }).success).toBe(false);
    const error = String(
      (result as { error?: unknown }).error ??
        (result as { data?: unknown }).data ??
        ''
    );
    expect(error).toContain('不支持按文本读取');
    expect(error).not.toContain('\uFFFD');
    expect(
      String((result as { metadata?: { hint?: string } }).metadata?.hint ?? '')
    ).toContain('不要改用脚本');
  });

  it('损坏的 pptx（zip 内无幻灯片）⇒ 结构化错误 + hint，无 npm install', async () => {
    const path = join(dir, 'broken.pptx');
    writeFileSync(path, buildZip([{ name: 'a.txt', data: Buffer.from('x') }]));

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect((result as { success?: boolean }).success).toBe(false);
    const error = String((result as { error?: unknown }).error ?? '');
    expect(error).not.toContain('npm install');
    const hint = String(
      (result as { metadata?: { hint?: string } }).metadata?.hint ?? ''
    );
    expect(hint).toContain('不要改用脚本');
  });

  it('UTF-16 BOM 文本仍按文本读取（不误判为二进制）', async () => {
    const path = join(dir, 'utf16.txt');
    const content = '\uFEFFhello 世界';
    const buf = Buffer.from(content, 'utf16le');
    writeFileSync(path, buf);

    const result = await new FileReadTool().execute({ file_path: path }, CTX);
    expect((result as { success?: boolean }).success).not.toBe(false);
  });
});
