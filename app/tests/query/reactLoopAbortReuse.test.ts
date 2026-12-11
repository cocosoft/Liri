/**
 * 2026-12-11（复查 R2）：**中止控制器必须随 run 重建**。
 *
 * 背景：骨架 `config.abortSignal` 恒指向自有 `_abortController`（构造期赋值），而 `abort()`
 * 直接中止它、从不重建 ⇒ 复用实例（TAOR 按会话缓存、batch 复用）一旦被中止过，之后每一段
 * run 在循环顶部就命中 `aborted`，**零轮收尾**，且归因永远是上一次的中止。
 *
 * 修复前：第二个用例收尾原因为 `aborted` 且 `rounds === 1`（reason 从未被调用）。
 */
import { describe, expect, it } from 'bun:test';
import { ReActLoop } from '@modules/query/ReActLoop';
import { createSystemAbortReason } from '@modules/query/ReActLoop';
import type {
  ActResult,
  ReActEvent,
  ReasonResult,
} from '@modules/query/ReActLoop';

interface Outcome {
  reason: string;
  rounds: number;
}

class MiniLoop extends ReActLoop<{ prompt: string }, undefined, Outcome> {
  private rounds = 0;

  constructor(config?: { abortSignal?: AbortSignal }) {
    super({ maxIterations: 5, ...config });
  }

  /** 与生产子类一致：每次 run 开头复位 run 级状态 */
  beginRun(): void {
    this.resetRunState();
  }

  protected async *reason(): AsyncGenerator<
    ReActEvent,
    ReasonResult<undefined>
  > {
    this.rounds += 1;
    return { text: 'ok', toolCalls: [], finishReason: 'stop' };
  }

  protected async *act(): AsyncGenerator<ReActEvent, ActResult> {
    return { results: [], allSucceeded: true, anyAborted: false };
  }

  protected shouldContinue(): boolean {
    return false;
  }

  protected finalize(): Outcome {
    return { reason: this.getTerminationReason(), rounds: this.rounds };
  }
}

async function drain(loop: MiniLoop): Promise<Outcome> {
  const iterator = loop.run({ prompt: 'x' });
  let next = await iterator.next();
  while (!next.done) next = await iterator.next();
  return next.value as Outcome;
}

describe('复用实例：中止控制器随 run 重建', () => {
  it('中断过一段之后，下一段仍能正常推进（不再零轮收尾）', async () => {
    const loop = new MiniLoop();
    const first = await drain(loop);
    expect(first).toEqual({ reason: 'completed', rounds: 1 });

    // 用户点停止（中止的是骨架自有控制器）
    loop.abort();
    expect(loop.getTerminationReason()).toBe('aborted');

    loop.beginRun();
    const second = await drain(loop);
    // 修复前：config.abortSignal 永久 aborted ⇒ reason 从未被调用（rounds 停在 1）
    expect(second).toEqual({ reason: 'completed', rounds: 2 });
  });

  it('外部信号构造期已中止 ⇒ 复位后仍是中止态，且保留 system 归因', async () => {
    const ac = new AbortController();
    ac.abort(createSystemAbortReason());
    const loop = new MiniLoop({ abortSignal: ac.signal });

    loop.beginRun();
    // 重建控制器后必须立刻恢复中止态，否则会把"断线的那一段"当成正常开始
    expect(loop.getTerminationReason()).toBe('system_aborted');
  });

  it('外部信号在新一段开始后中止 ⇒ 联动仍然生效（监听指向重建后的控制器）', async () => {
    const ac = new AbortController();
    const loop = new MiniLoop({ abortSignal: ac.signal });
    await drain(loop);

    loop.beginRun();
    ac.abort();
    expect(loop.getTerminationReason()).toBe('aborted');
  });
});
