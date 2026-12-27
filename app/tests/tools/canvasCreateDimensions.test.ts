/**
 * Issue #1663：CanvasTool create 宽高必须校验为有限整数（1-8192），
 * NaN / 小数 / 非数值不得创建非法画布。
 */
import { describe, it, expect } from 'bun:test';
import { CanvasTool } from '../../../packages/tool-media/src/tool-media/CanvasTool';

describe('CanvasTool create 尺寸校验（Issue #1663）', () => {
  it('NaN / 小数 / 字符串宽高均被拒绝', async () => {
    const tool = new CanvasTool();
    for (const width of [Number.NaN, 1.5, '100'] as const) {
      const r = await tool.execute(
        { action: 'create', width: width as number, height: 100 },
        {} as never
      );
      expect(r.success).toBe(false);
      expect(String(r.error)).toContain('Width and height must be 1-8192');
    }
    for (const height of [Number.NaN, Number.POSITIVE_INFINITY] as const) {
      const r = await tool.execute(
        { action: 'create', width: 100, height },
        {} as never
      );
      expect(r.success).toBe(false);
      expect(String(r.error)).toContain('Width and height must be 1-8192');
    }
  });

  it('负向对照：合法整数与缺省宽高仍成功', async () => {
    const tool = new CanvasTool();
    const r1 = await tool.execute(
      { action: 'create', width: 320, height: 200 },
      {} as never
    );
    expect(r1.success).toBe(true);
    expect(r1.data).toMatchObject({ width: 320, height: 200 });

    const r2 = await tool.execute({ action: 'create' }, {} as never);
    expect(r2.success).toBe(true);
    expect(r2.data).toMatchObject({ width: 800, height: 600 });
  });
});
