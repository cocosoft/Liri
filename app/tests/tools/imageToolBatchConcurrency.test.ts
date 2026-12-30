/**
 * Issue #1359：ImageTool batch 的 concurrency 必须归一化到合法正整数，
 * 避免 0/负数/字符串导致无限循环、NaN 导致 0 操作却谎报成功。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ImageTool } from '../../../packages/tool-media/src/tool-media/ImageTool';
import * as imageToolModule from '../../../packages/tool-media/src/tool-media/ImageTool';
import { createManagedMediaTempDir } from '../helpers/managedMediaTempDir';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const normalizeBatchConcurrency = (
  imageToolModule as unknown as {
    normalizeBatchConcurrency?: (value: unknown) => number;
  }
).normalizeBatchConcurrency;

describe('ImageTool batch concurrency 归一化（Issue #1359）', () => {
  it('normalizeBatchConcurrency 对非法值回退并按 [1,16] 夹取', () => {
    expect(typeof normalizeBatchConcurrency).toBe('function');
    expect(normalizeBatchConcurrency!(undefined)).toBe(4);
    expect(normalizeBatchConcurrency!(Number.NaN)).toBe(4);
    expect(normalizeBatchConcurrency!('2')).toBe(4);
    expect(normalizeBatchConcurrency!(Infinity)).toBe(4);
    expect(normalizeBatchConcurrency!(0)).toBe(1);
    expect(normalizeBatchConcurrency!(-5)).toBe(1);
    expect(normalizeBatchConcurrency!(3.9)).toBe(3);
    expect(normalizeBatchConcurrency!(100)).toBe(16);
  });

  it('concurrency=0 不挂起并正常完成 resize', async () => {
    if (typeof normalizeBatchConcurrency !== 'function') {
      expect(typeof normalizeBatchConcurrency).toBe('function');
      return;
    }
    // #2410：ImageTool 输出走受管目录白名单 ⇒ 夹具落在受管 media 根下
    const managed = createManagedMediaTempDir();
    const dir = managed.makeDir('img-batch-conc-');
    try {
      const input = join(dir, 'in.png');
      const output = join(dir, 'out.png');
      writeFileSync(input, TINY_PNG);
      const result = await new ImageTool().execute(
        {
          action: 'batch',
          inputPath: input,
          operations: [{ action: 'resize', width: 10, outputPath: output }],
          concurrency: 0,
        },
        {} as never
      );
      expect(result.success).toBe(true);
      const data = result.data as { batchResults?: unknown[] };
      expect(data.batchResults?.length).toBe(1);
      expect(existsSync(output)).toBe(true);
    } finally {
      managed.dispose();
    }
  });

  it('concurrency=NaN 不静默跳过操作', async () => {
    if (typeof normalizeBatchConcurrency !== 'function') {
      expect(typeof normalizeBatchConcurrency).toBe('function');
      return;
    }
    const managed = createManagedMediaTempDir();
    const dir = managed.makeDir('img-batch-conc-nan-');
    try {
      const input = join(dir, 'in.png');
      const output = join(dir, 'out.png');
      writeFileSync(input, TINY_PNG);
      const result = await new ImageTool().execute(
        {
          action: 'batch',
          inputPath: input,
          operations: [{ action: 'resize', width: 10, outputPath: output }],
          concurrency: Number.NaN,
        },
        {} as never
      );
      expect(result.success).toBe(true);
      const data = result.data as { batchResults?: unknown[] };
      expect(data.batchResults?.length).toBe(1);
      expect(existsSync(output)).toBe(true);
    } finally {
      managed.dispose();
    }
  });
});
