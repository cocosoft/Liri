import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveDataDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  getCalibrationFactor,
  persistCalibrationFactor,
  resetCalibrationStoreCacheForTest,
} from '@modules/tokenBudget/CalibrationStore';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-cal-store-'));
  setUserDataDirOverride(root);
  resetCalibrationStoreCacheForTest();
});

afterEach(() => {
  resetCalibrationStoreCacheForTest();
  setUserDataDirOverride(null);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // @ignore-catch — 临时目录清理失败交给系统回收
  }
});

describe('Phase 38：校准存储格式版本迁移', () => {
  it('旧版纯 map 因子（可能被旧估算器污染）不再恢复', () => {
    const file = join(resolveDataDir(), 'calibration.json');
    mkdirSync(resolveDataDir(), { recursive: true });
    writeFileSync(file, JSON.stringify({ 'deepseek-v4-flash': 2.13 }), 'utf8');
    expect(getCalibrationFactor('deepseek-v4-flash')).toBeUndefined();
  });

  it('v2 格式因子可恢复，并继续以 v2 落盘', async () => {
    mkdirSync(resolveDataDir(), { recursive: true });
    writeFileSync(
      join(resolveDataDir(), 'calibration.json'),
      JSON.stringify({ version: 2, factors: { m: 1.05 } }),
      'utf8'
    );
    expect(getCalibrationFactor('m')).toBe(1.05);

    persistCalibrationFactor('m', 1.1);
    await new Promise((resolve) => setTimeout(resolve, 600));
    resetCalibrationStoreCacheForTest();
    expect(getCalibrationFactor('m')).toBe(1.1);
    const parsed = JSON.parse(
      readFileSync(join(resolveDataDir(), 'calibration.json'), 'utf8')
    ) as { version: number; factors: Record<string, number> };
    expect(parsed.version).toBe(2);
    expect(parsed.factors.m).toBe(1.1);
  });
});
