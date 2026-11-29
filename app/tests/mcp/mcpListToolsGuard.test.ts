/**
 * `GET /v1/mcp/tools` 的 manager 护栏（2026-11-29 复核）
 *
 * 背景：历史上在 bun 并发测试里观测到"模块实例不完整（缺 `getServerInfos`）"，旧实现
 * **静默**返回空列表 —— 违反 CS03-002（回退不得吞掉错误）与 AR-3（不得把"没跑成"伪装成
 * "没有数据"）。现改为返回 `degraded` 标记，由处理器 `warn` 留痕。
 */
import { describe, expect, it } from 'bun:test';

import { readMcpServerInfos } from '../../src/infrastructure/http/handlers/mcp-marketplace-handlers';

describe('readMcpServerInfos', () => {
  it('完整管理器 ⇒ 原样返回投影，degraded=false', () => {
    const infos = [{ name: 's1', tools: [] }];
    expect(readMcpServerInfos({ getServerInfos: () => infos })).toEqual({
      infos,
      degraded: false,
    });
  });

  it('实例不完整（方法缺失）⇒ 空列表 + degraded=true（不再静默）', () => {
    expect(readMcpServerInfos({})).toEqual({ infos: [], degraded: true });
  });
});
