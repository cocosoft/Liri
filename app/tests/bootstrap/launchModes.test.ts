/**
 * 启动模式注册表与 Phase 7 分发（S3，2026-11-29）
 *
 * 验收（方案 §5 S3）：
 * ① 缺注册 ⇒ fail-closed（抛错点名，不静默回退 REPL）；
 * ② 已注册 ⇒ 被调用一次且收到管道上下文；
 * ③ 集成：`mode:'test'` 在**未注册**时管道中止、**注册后**走通。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import {
  dispatchLaunchMode,
  registerLaunchMode,
  resetLaunchModes,
  resolveLaunchMode,
} from '../../src/bootstrap/launchModes.js';
import { BootPhase } from '../../src/bootstrap/pipeline/BootPhase.js';
import { BootPipeline } from '../../src/bootstrap/pipeline/BootPipeline.js';

afterEach(() => {
  resetLaunchModes();
});

describe('launchModes 注册表', () => {
  it('注册后可解析，未注册返回 undefined', () => {
    const handler = (): void => {};
    registerLaunchMode('repl', handler);

    expect(resolveLaunchMode('repl')).toBe(handler);
    expect(resolveLaunchMode('test')).toBeUndefined();
  });

  it('缺注册 ⇒ 抛错并点名模式（fail-closed，不回退 REPL）', async () => {
    await expect(
      dispatchLaunchMode({
        mode: 'mcp',
        data: new Map(),
        failures: [],
        runStep: async () => undefined,
      })
    ).rejects.toThrow('未注册的启动模式: mcp');
  });

  it('已注册 ⇒ 交给启动器一次，上下文原样传递', async () => {
    const seen: string[] = [];
    registerLaunchMode('daemon', (ctx) => {
      seen.push(ctx.mode);
    });

    await dispatchLaunchMode({
      mode: 'daemon',
      data: new Map(),
      failures: [],
      runStep: async () => undefined,
    });

    expect(seen).toEqual(['daemon']);
  });
});

describe('Phase 7 与管道集成', () => {
  function createPipeline(): BootPipeline {
    const pipeline = new BootPipeline();
    pipeline.register({
      id: 'interface:start',
      phase: BootPhase.INTERFACE_START,
      critical: true,
      handler: (ctx) => dispatchLaunchMode(ctx),
    });
    return pipeline;
  }

  it('mode:test 未注册 ⇒ critical 失败并中止（success=false）', async () => {
    const result = await createPipeline().execute({ mode: 'test' });

    expect(result.success).toBe(false);
    expect(result.phases.at(-1)?.phase).toBe(BootPhase.INTERFACE_START);
    const phase7 = result.phases.find(
      (p) => p.phase === BootPhase.INTERFACE_START
    );
    expect(phase7?.success).toBe(false);
    expect(phase7?.failures[0]?.message).toContain('未注册的启动模式: test');
  });

  it('mode:test 注册后 ⇒ 走通（success=true 且启动器被调用）', async () => {
    const ran: string[] = [];
    registerLaunchMode('test', (ctx) => {
      ran.push(ctx.mode);
    });

    const result = await createPipeline().execute({ mode: 'test' });

    expect(ran).toEqual(['test']);
    expect(result.success).toBe(true);
    expect(result.phases).toHaveLength(8);
  });
});
