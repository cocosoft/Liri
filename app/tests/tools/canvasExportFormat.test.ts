/**
 * Issue #1370：Canvas 导出必须拒绝未支持的 format，不得静默输出 PNG
 * 并以目标 format 命名/上报。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanvasTool } from '@openliri/tool-media';

const ctx = {} as never;

async function createCanvas(tool: CanvasTool): Promise<string> {
  const created = await tool.execute(
    { action: 'create', width: 10, height: 10 },
    ctx
  );
  expect(created.success).toBe(true);
  return (created.data as { canvasId: string }).canvasId;
}

describe('Canvas 导出格式校验（Issue #1370）', () => {
  it('未支持格式明确失败且不写盘', async () => {
    const tool = new CanvasTool();
    const canvasId = await createCanvas(tool);

    for (const format of ['gif', 'bmp']) {
      const outputPath = join(
        tmpdir(),
        `issue1370-${Date.now()}-${Math.random().toString(36).slice(2)}.${format}`
      );
      try {
        const result = await tool.execute(
          {
            action: 'export',
            canvasId,
            format: format as never,
            outputPath,
          },
          ctx
        );
        expect(result.success).toBe(false);
        expect(String(result.error)).toContain('Unsupported format');
        expect(existsSync(outputPath)).toBe(false);
      } finally {
        rmSync(outputPath, { force: true });
      }
    }
  });

  it('合法格式 png/jpeg/webp/svg 导出仍成功', async () => {
    const tool = new CanvasTool();
    const canvasId = await createCanvas(tool);

    for (const format of ['png', 'jpeg', 'webp', 'svg'] as const) {
      const ext = format === 'jpeg' ? 'jpg' : format;
      const outputPath = join(
        tmpdir(),
        `issue1370-ok-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`
      );
      try {
        const result = await tool.execute(
          {
            action: 'export',
            canvasId,
            format,
            outputPath,
          },
          ctx
        );
        expect(result.success).toBe(true);
        expect(existsSync(outputPath)).toBe(true);
      } finally {
        rmSync(outputPath, { force: true });
      }
    }
  });
});
