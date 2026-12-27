/**
 * Issue #1438：MediaStore.getInfo / media_info 必须拒绝目录等非常规文件，
 * 不得把目录当作媒体文件返回成功元数据。
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMediaInfoTool } from '../../../packages/tool-media/src/tool-media/MediaInfoTool';
import { MediaStore } from '../../../packages/infra/src/media/store/MediaStore';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

describe('media_info 目录校验（Issue #1438）', () => {
  it('目录路径返回 FAILURE 且无 data', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'media-info-dir-'));
    try {
      const result = await createMediaInfoTool().execute(
        { filePath: dir },
        {} as never
      );
      expect(result.status).toBe(ToolExecutionStatus.FAILURE);
      expect(result.data).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('MediaStore.getInfo 对目录返回 null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'media-info-store-dir-'));
    try {
      const store = new MediaStore({ basePath: join(dir, 'store') });
      expect(store.getInfo(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('负向对照：合法 PNG 文件仍 SUCCESS 并带格式与尺寸', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'media-info-file-'));
    try {
      const file = join(dir, 'tiny.png');
      writeFileSync(file, TINY_PNG);
      const result = await createMediaInfoTool().execute(
        { filePath: file },
        {} as never
      );
      expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
      const data = result.data as {
        format: string;
        dimensions?: { width: number; height: number };
      };
      expect(data.format).toBe('image/png');
      expect(data.dimensions).toEqual({ width: 1, height: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
