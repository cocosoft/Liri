/**
 * T1 启动管道与双轨开关（S4，2026-11-29）
 *
 * 验收（方案 §5 S4）：
 * ① 开关语义：仅 `LIRI_BOOT_PIPELINE=1` 走管道（默认关 ⇒ 内联路径，回滚 = 关开关）；
 * ② 管道只接管 T1：注册 `di:startup`（critical）与 `domain:t1-steps` 两个 handler，
 *    其余阶段为空 ⇒ T2 模式分发 / T3 收尾仍由 `launch()` 承担。
 */
import { describe, expect, it } from 'bun:test';

import type { Logger } from '@openliri/infra/monitoring';

import {
  createT1Pipeline,
  shouldUseBootPipeline,
  type T1PipelineOptions,
} from '../../src/bootstrap/bootT1Pipeline.js';
import { BootPhase } from '../../src/bootstrap/pipeline/BootPhase.js';

const options: T1PipelineOptions = {
  mode: 'test',
  logger: {} as unknown as Logger,
  resolveDefaultTiers: async () => ({
    simple: { model: '', providerHint: '' },
    medium: { model: '', providerHint: '' },
    complex: { model: '', providerHint: '' },
    reasoning: { model: '', providerHint: '' },
  }),
};

describe('shouldUseBootPipeline', () => {
  it('仅 LIRI_BOOT_PIPELINE=1 为真（默认关，回滚 = 关开关）', () => {
    expect(shouldUseBootPipeline({ LIRI_BOOT_PIPELINE: '1' })).toBe(true);
    expect(shouldUseBootPipeline({})).toBe(false);
    expect(shouldUseBootPipeline({ LIRI_BOOT_PIPELINE: '0' })).toBe(false);
    expect(shouldUseBootPipeline({ LIRI_BOOT_PIPELINE: 'true' })).toBe(false);
  });
});

describe('createT1Pipeline', () => {
  it('只注册 T1 的两个阶段（其余阶段留空 ⇒ T2/T3 仍在 launch()）', () => {
    const handlers = createT1Pipeline(options).getHandlers();

    expect(handlers.map((h) => h.id).sort()).toEqual([
      'di:startup',
      'domain:t1-steps',
    ]);
    expect(handlers.find((h) => h.id === 'di:startup')?.phase).toBe(
      BootPhase.DI_STARTUP
    );
    expect(handlers.find((h) => h.id === 'domain:t1-steps')?.phase).toBe(
      BootPhase.DOMAIN_INIT
    );
  });

  it('模块系统启动为 critical，领域步骤为非 critical（失败记录后继续）', () => {
    const handlers = createT1Pipeline(options).getHandlers();

    expect(handlers.find((h) => h.id === 'di:startup')?.critical).toBe(true);
    expect(
      handlers.find((h) => h.id === 'domain:t1-steps')?.critical
    ).toBeUndefined();
  });
});
