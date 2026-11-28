// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `monitor` 工具的**声明 vs 实现**（2026-11-28，11-26 盘点 §7.11）。
 *
 * 背景：`disk` / `network` 在本构建未实现，旧实现却返回 `success=true` + 一句
 * "… not fully implemented"（桩 + 假成功，CS04 同类危害：模型会把占位串当数据继续）。
 * 本案钉住三件事：
 * ① 声明面只留 `memory` / `cpu`（入参 enum 与出参 schema 一致）；
 * ② 旧调用 `disk` / `network` ⇒ `success=false` + 结构化 `metric_unavailable`；
 * ③ 已实现的 `memory` / `cpu` 路径未被误伤。
 */

import { describe, expect, it } from 'bun:test';
import { MonitorTool } from '@openliri/tool-task';

const CTX = {} as never;

describe('monitor：未实现指标不再假成功（§7.11）', () => {
  const tool = new MonitorTool();

  it('声明面只留 memory / cpu（入参与出参一致）', () => {
    const metricParam = tool.params.find((p) => p.name === 'metric');
    expect(metricParam?.enum).toEqual(['memory', 'cpu']);
    const declared = tool.getInfo().outputJsonSchema as {
      properties?: { metric?: { enum?: string[] } };
    };
    expect(declared.properties?.metric?.enum).toEqual(['memory', 'cpu']);
  });

  for (const metric of ['disk', 'network'] as const) {
    it(`旧调用 metric=${metric} ⇒ success=false + metric_unavailable`, async () => {
      const r = await tool.execute({ metric }, CTX);
      expect(r.success).toBe(false);
      expect(String(r.error)).toContain('not available in this build');
      expect(r.metadata).toMatchObject({
        reason: 'metric_unavailable',
        metric,
      });
    });
  }

  it('已实现指标未误伤：memory / cpu 仍成功', async () => {
    for (const metric of ['memory', 'cpu'] as const) {
      const r = await tool.execute({ metric }, CTX);
      expect(r.success).toBe(true);
      expect((r.data as { metric?: string }).metric).toBe(metric);
    }
  });

  it('非法指标只提示已实现取值（不再宣传 disk/network）', async () => {
    const r = await tool.execute({ metric: 'bogus' }, CTX);
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain('memory, cpu');
    expect(String(r.error)).not.toContain('disk');
  });
});
