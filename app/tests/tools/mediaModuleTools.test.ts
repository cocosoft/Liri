/**
 * A6-1-1 media 试点：工具清单归位到 @openliri/tool-media 后与治理表一一对应
 */
import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  createMediaModuleTools,
  getManagedMediaAllowedDirs,
  resolveSafePath,
} from '@openliri/tool-media';
import { MEDIA_TOOL_GOVERNANCE } from '../../src/tools/moduleToolGovernance';
import { MODULE_DEFINITIONS } from '../../src/modules/ModuleDefinitions';

describe('A6-1-1 media 模块工具清单归位', () => {
  it('包内 createMediaModuleTools() 返回 17 个工具，名称唯一且与治理表一致', () => {
    const tools = createMediaModuleTools();
    expect(tools.length).toBe(17);
    const names = tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(17);
    expect([...names].sort()).toEqual(
      MEDIA_TOOL_GOVERNANCE.map((gov) => gov.name).sort()
    );
    for (const tool of tools) {
      expect(typeof tool.execute).toBe('function');
    }
  });

  it('media 模块定义声明 image_generation 能力（A6-1-0 衔接）', () => {
    expect(MODULE_DEFINITIONS['media']?.pluginCapability).toBe(
      'image_generation'
    );
  });

  it('media_info 读取受管临时目录中的渲染页图（不再以不在媒体目录拒绝）', async () => {
    // 2026-12-19 真机 session_mxtbndkb055f60ad73：document_render / media_pdf_extract
    // 的页图落在 `~/.pyapp/temp/pdf-pages/...`，media_info 旧路径闸直接拒绝。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pyapp-media-info-'));
    const file = path.join(dir, 'page-01.png');
    const png = Buffer.alloc(64);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(2, 16);
    png.writeUInt32BE(3, 20);
    fs.writeFileSync(file, png);
    try {
      const tool = createMediaModuleTools().find(
        (t) => t.name === 'media_info'
      );
      expect(tool).toBeDefined();
      const result = await tool!.execute({ filePath: file }, {} as never);
      expect(result.status).toBe('success');
      const data = result.data as { dimensions?: unknown };
      expect(data?.dimensions).toEqual({ width: 2, height: 3 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('media_image_convert 输入不限受管目录（仍限制输出写路径）', async () => {
    // 2026-12-19 真机 session_mxtbndkb055f60ad73 seq 586：页图在 `~/.pyapp/temp/...`，
    // 旧输入闸以「路径不在允许的目录范围内」拒绝。输入应为纯读路径；输出仍受写边界约束。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pyapp-img-convert-'));
    const input = path.join(dir, 'page-01.jpg');
    const output = path.join(dir, 'page-01.png');
    fs.writeFileSync(input, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    try {
      const tool = createMediaModuleTools().find(
        (t) => t.name === 'media_image_convert'
      );
      expect(tool).toBeDefined();
      const result = await tool!.execute(
        { input, output, format: 'png' },
        {} as never
      );
      expect(result.status).toBe('failure');
      // 输入已放行（不再被输入闸拒绝），失败原因落在受管的输出路径上
      expect(String(result.error)).toContain(output);
      expect(String(result.error)).not.toContain(input);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('media 输出允许落受管 temp（与渲染页图同目录）', () => {
    // 2026-12-19 真机复验 seq 898：media_image_crop 输出到
    // `~/.pyapp/temp/pdf-pages/page1_top.jpg` 被旧受管目录白名单拒绝（缺 temp）。
    // 取 `getManagedMediaAllowedDirs()`（与 resolveSafePath 同一快照，测试数据目录隔离下更稳）。
    const tempRoot = getManagedMediaAllowedDirs().find((dir) =>
      /[\\/]temp([\\/]|$)/i.test(dir)
    );
    expect(tempRoot).toBeDefined();
    const out = path.join(tempRoot!, 'pdf-pages', 'page1_top.jpg');
    expect(resolveSafePath(out).valid).toBe(true);
  });
});
