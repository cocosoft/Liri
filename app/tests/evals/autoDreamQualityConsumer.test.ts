// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * U4 §5 用例 8（消费方端到端）：AutoDream 会话清单按在线质量分取数。
 *
 * 锁死：有摘要 ⇒ 追加「在线质量」行；无数据/取数失败 ⇒ 只输出会话 id（不造 0 分、不影响主流程）；
 * 单次最多 30 个会话取质量摘要（成本上限）。
 */
import { describe, expect, it, afterEach } from 'bun:test';
import { buildSessionLines } from '@openliri/infra/chronos';
import { registerSessionQualitySpi } from '@openliri/kernel/spi';

const fakeContainer = {
  registerDescriptor: () => {},
} as unknown as Parameters<typeof registerSessionQualitySpi>[0];

async function installQualityPort(
  impl: (sessionId: string) => Promise<{
    total: number;
    avgScore: number;
    highValueTurns: number[];
    lowValueTurns: number[];
  } | null>
): Promise<void> {
  await registerSessionQualitySpi(fakeContainer, {
    getTurnQualitySummary: impl,
  });
}

afterEach(async () => {
  // 还原为"无数据"语义（与未注册代理等价，不污染其它测试）
  await installQualityPort(async () => null);
});

describe('AutoDream 会话清单消费在线质量分（U4 §D6 / 用例 8）', () => {
  it('有摘要 ⇒ 追加均分/高价值轮/低价值轮', async () => {
    await installQualityPort(async (sid) =>
      sid === 's1'
        ? {
            total: 3,
            avgScore: 0.8,
            highValueTurns: [1, 3],
            lowValueTurns: [2],
          }
        : null
    );

    const lines = await buildSessionLines(['s1', 's2']);
    expect(lines).toContain(
      '- s1（在线质量：均分 0.80；高价值轮 1,3；低价值轮 2）'
    );
    expect(lines).toContain('- s2');
    expect(lines).not.toContain('s2（在线质量');
  });

  it('取数失败/无高价值轮 ⇒ 降级为会话 id 或「无」，不伪造 0 分', async () => {
    await installQualityPort(async (sid) => {
      if (sid === 'boom') throw new Error('read failed');
      if (sid === 'empty') {
        return {
          total: 0,
          avgScore: 0,
          highValueTurns: [],
          lowValueTurns: [],
        };
      }
      return {
        total: 1,
        avgScore: 0.55,
        highValueTurns: [],
        lowValueTurns: [],
      };
    });

    const lines = await buildSessionLines(['boom', 'empty', 'mid']);
    expect(lines).toContain('- boom');
    expect(lines).not.toContain('boom（在线质量');
    expect(lines).toContain('- empty');
    expect(lines).not.toContain('empty（在线质量');
    expect(lines).toContain(
      '- mid（在线质量：均分 0.55；高价值轮 无；低价值轮 无）'
    );
  });

  it('超过 30 个会话 ⇒ 第 31 个起不取质量摘要（成本上限）', async () => {
    const called: string[] = [];
    await installQualityPort(async (sid) => {
      called.push(sid);
      return {
        total: 1,
        avgScore: 0.9,
        highValueTurns: [1],
        lowValueTurns: [],
      };
    });

    const ids = Array.from({ length: 31 }, (_, i) => `s${i + 1}`);
    const lines = await buildSessionLines(ids);
    expect(called).toHaveLength(30);
    expect(called).not.toContain('s31');
    expect(lines).toContain('- s31');
    expect(lines).not.toContain('s31（在线质量');
  });
});
