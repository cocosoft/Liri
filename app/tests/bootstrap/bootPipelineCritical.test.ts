/**
 * BootPipeline critical 语义（S2，2026-11-29）
 *
 * 验收（方案 §5 S2）：
 * ① critical 处理器失败 ⇒ 本阶段标记失败、同阶段剩余处理器与后续阶段**都不执行**，且不发 boot:complete；
 * ② 非 critical 处理器失败 ⇒ 只记录（`PhaseResult.failures`），后续阶段继续、成功标志维持现状。
 */
import { describe, expect, it } from 'bun:test';

import { BootPhase } from '../../src/bootstrap/pipeline/BootPhase.js';
import { BootPipeline } from '../../src/bootstrap/pipeline/BootPipeline.js';

describe('BootPipeline critical 语义', () => {
  it('critical 失败：中止后续处理器与后续阶段，并记为启动失败', async () => {
    const pipeline = new BootPipeline();
    const ran: string[] = [];
    const events: string[] = [];
    pipeline.on('boot:error', () => events.push('boot:error'));
    pipeline.on('boot:complete', () => events.push('boot:complete'));

    pipeline.register({
      id: 'critical-fail',
      phase: BootPhase.CONFIG_LOAD,
      critical: true,
      handler: async () => {
        ran.push('critical-fail');
        throw new Error('配置不可用');
      },
    });
    pipeline.register({
      id: 'same-phase-after',
      phase: BootPhase.CONFIG_LOAD,
      handler: async () => {
        ran.push('same-phase-after');
      },
    });
    pipeline.register({
      id: 'next-phase',
      phase: BootPhase.CORE_INFRA,
      handler: async () => {
        ran.push('next-phase');
      },
    });

    const result = await pipeline.execute({ mode: 'test' });

    expect(ran).toEqual(['critical-fail']);
    expect(result.success).toBe(false);
    // 阶段 1（环境检测）无处理器，仍计入；阶段 2（配置加载）后即中止 ⇒ 共 2 条
    expect(result.phases).toHaveLength(2);
    const configPhase = result.phases.find(
      (p) => p.phase === BootPhase.CONFIG_LOAD
    );
    expect(configPhase?.success).toBe(false);
    expect(configPhase?.failedCount).toBe(1);
    expect(configPhase?.failures).toEqual([
      { id: 'critical-fail', message: '配置不可用' },
    ]);
    // 中止 ⇒ 只报错，不得发"启动完成"
    expect(events).toEqual(['boot:error']);
  });

  it('非 critical 失败：只记录，同阶段与后续阶段继续执行（成功标志维持现状）', async () => {
    const pipeline = new BootPipeline();
    const ran: string[] = [];

    pipeline.register({
      id: 'optional-fail',
      phase: BootPhase.CONFIG_LOAD,
      handler: async () => {
        throw new Error('可选配置缺失');
      },
    });
    pipeline.register({
      id: 'same-phase',
      phase: BootPhase.CONFIG_LOAD,
      handler: async () => {
        ran.push('same-phase');
      },
    });
    pipeline.register({
      id: 'next-phase',
      phase: BootPhase.CORE_INFRA,
      handler: async () => {
        ran.push('next-phase');
      },
    });

    const result = await pipeline.execute({ mode: 'test' });

    expect(ran).toEqual(['same-phase', 'next-phase']);
    expect(result.phases).toHaveLength(8);
    const configPhase = result.phases.find(
      (p) => p.phase === BootPhase.CONFIG_LOAD
    );
    expect(configPhase?.success).toBe(true);
    expect(configPhase?.failedCount).toBe(1);
    expect(configPhase?.failures).toEqual([
      { id: 'optional-fail', message: '可选配置缺失' },
    ]);
    // 现状（S2 不改）：非 critical 失败不计入整体失败
    expect(result.success).toBe(true);
  });
});
