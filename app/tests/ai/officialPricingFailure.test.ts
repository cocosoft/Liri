// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #330：官方价格同步失败必须抛出异常（不能吞成 0），
 * 让 API handler / 启动步骤能识别失败而非误报「已是最新」。
 */
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'official-pricing-fail-'));
const prevDataDir = process.env.LIRI_DATA_DIR;
process.env.LIRI_DATA_DIR = dataDir;

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = prevDataDir;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows：句柄释放滞后 ⇒ 交给系统临时目录清理
  }
});

describe('applyOfficialPricing 失败传播（Issue #330）', () => {
  it('upsertPricing 抛错时 applyOfficialPricing 必须 reject 而非返回 0', async () => {
    const { ModelPricingService } =
      await import('../../src/ai/models/ModelPricingService');
    const instance = ModelPricingService.getInstance();
    await instance.initialize();

    const spy = spyOn(instance, 'upsertPricing').mockRejectedValue(
      new Error('official sync boom')
    );
    try {
      const { applyOfficialPricing } =
        await import('../../src/ai/config/official-pricing');
      let err: unknown;
      try {
        await applyOfficialPricing();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('official sync boom');
    } finally {
      spy.mockRestore();
      instance.close();
    }
  });
});
