/**
 * 2026-12-10 / 2026-12-11（真机 `session_mxhlesj1a944eadb81`、`session_mxhtsz9ea02caf5fca`）：
 * 强制收敛的**归因路径 A**回归。
 *
 * 旧实现把 `maxIterations` 收到当前轮 ⇒ 收尾被折叠成 `max_turns`，文案显示被改写后的
 * 假上限 `(23)`，且 `exploration_fatigue` 相位/原因码是死配置。
 * 路径 A：独立标记 + 真实相位。
 * 2026-12-11 补：原因码由 `forceConvergeReason` **自报**（`explore_budget_exhausted` 也不再
 * 借 `max_turns`）、事件携带原因、收尾正文由 app 侧单一来源生成，且 `state.iteration` 随
 * run 归零（复用实例不再"零轮收尾"）。
 */
import { describe, expect, test } from 'bun:test';
import { ReActLoop } from '@modules/query/ReActLoop';
import type {
  ActResult,
  ReasonResult,
  ReActEvent,
  ReActState,
} from '@modules/query/ReActLoop';
import { resolveTerminationOutput } from '@modules/chat/terminationOutput';

interface TestResult {
  phase: string;
  reason: string;
  lastError?: string;
  iteration: number;
  maxIterations: number;
  /** 2026-12-11（复查项 F）：被"先到先得"压制的其它收敛原因 */
  superseded?: string[];
}

class ConvergeLoop extends ReActLoop<
  { prompt: string },
  undefined,
  TestResult
> {
  private rounds = 0;

  constructor(private readonly convergeReason: string | string[]) {
    super({ maxIterations: 10 });
  }

  protected async *reason(): AsyncGenerator<
    ReActEvent,
    ReasonResult<undefined>
  > {
    this.rounds += 1;
    return {
      text: '',
      toolCalls: [
        { id: `c${this.rounds}`, name: 'grep', input: { n: this.rounds } },
      ],
      finishReason: 'tool_calls',
    };
  }

  protected async *act(): AsyncGenerator<ReActEvent, ActResult> {
    // 第一轮工具执行后触发收敛（与探索疲劳 / 探索预算守卫同一入口）
    const reasons = Array.isArray(this.convergeReason)
      ? this.convergeReason
      : [this.convergeReason];
    for (const reason of reasons) this.requestForceConverge(reason);
    return {
      results: [
        {
          toolCallId: `c${this.rounds}`,
          name: 'grep',
          status: 'success' as const,
        },
      ],
      allSucceeded: true,
      anyAborted: false,
    };
  }

  protected shouldContinue(): boolean {
    return true;
  }

  /** 模拟宿主契约：每次 run 前调用 run 级复位（`ReActToolLoop.run()` 的同款入口） */
  beginRun(): void {
    this.resetRunState();
  }

  /**
   * 2026-12-11（复查 R3）：模拟"收敛请求已发出，但本段以**别的原因**收尾"
   *（相位落到终态）—— 判别器不得把结论改写成"收敛"。
   */
  simulateConvergeThenTerminal(phase: 'completed' | 'error'): void {
    this.requestForceConverge(
      Array.isArray(this.convergeReason)
        ? this.convergeReason[0]
        : this.convergeReason
    );
    this.state.phase = phase;
  }

  protected override getMaxIterationsSummary(): string | undefined {
    return 'SUMMARY-CONTENT';
  }

  protected finalize(state: ReActState): TestResult {
    return {
      phase: state.phase,
      reason: this.getTerminationReason(),
      ...(state.lastError ? { lastError: state.lastError } : {}),
      iteration: state.iteration,
      maxIterations: this.config.maxIterations,
      superseded: this.getSupersededConvergeReasons(),
    };
  }
}

async function drain(loop: ConvergeLoop) {
  const events: ReActEvent[] = [];
  const iterator = loop.run({ prompt: 'x' });
  let next = await iterator.next();
  while (!next.done) {
    events.push(next.value);
    next = await iterator.next();
  }
  return { events, result: next.value as TestResult };
}

/** 与 `terminationAlwaysHasText.test.ts` 同构的最小输入 */
function outputFor(input: {
  reason: 'exploration_fatigue' | 'explore_budget_exhausted' | 'read_reexplore';
  forcedConvergeReason?: string;
  summary?: string;
  superseded?: string[];
}) {
  return resolveTerminationOutput({
    reason: input.reason,
    iteration: 12,
    maxIterations: 30,
    ...(input.summary !== undefined
      ? { maxIterationsSummary: input.summary }
      : {}),
    ...(input.forcedConvergeReason
      ? { forcedConvergeReason: input.forcedConvergeReason }
      : {}),
    ...(input.superseded
      ? { supersededConvergeReasons: input.superseded }
      : {}),
    isLongTaskSignal: false,
    droppedToolCallsAtStop: 0,
    maxTotalDurationMs: 60_000,
    assistantMessageContent: '',
  });
}

describe('强制收敛归因（路径 A）', () => {
  test('相位/原因码为 exploration_fatigue，且不改写 maxIterations', async () => {
    const { result } = await drain(new ConvergeLoop('exploration_fatigue'));
    expect(result.phase).toBe('exploration_fatigue');
    expect(result.reason).toBe('exploration_fatigue');
    // 关键：真实配置上限保持不变（旧实现会被改成当前轮次）
    expect(result.maxIterations).toBe(10);
  });

  test('收尾正文由 app 侧单一来源生成（骨架不再自写散文）', async () => {
    const { result } = await drain(new ConvergeLoop('exploration_fatigue'));
    // 骨架只带结构化事实（相位/原因）；散文统一由 terminationOutput 生成，
    // 此前 `ReActLoop` 与 `forcedConvergeNotice` 各写一份（前缀还不一致）。
    expect(result.lastError).toBeUndefined();

    const output = outputFor({
      reason: 'exploration_fatigue',
      forcedConvergeReason: 'exploration_fatigue',
      summary: 'SUMMARY-CONTENT',
    });
    expect(output.suffix).toContain('收敛策略');
    expect(output.suffix).toContain('SUMMARY-CONTENT');
    expect(output.finishReason).toBe('exploration_fatigue');
  });

  test('仍产出收尾事件，且携带原因码/轮次（不再冒充轮次上限）', async () => {
    const { events } = await drain(new ConvergeLoop('exploration_fatigue'));
    const stop = events.find(
      (event): event is Extract<ReActEvent, { type: 'max_iterations' }> =>
        event.type === 'max_iterations'
    );
    expect(stop).toBeDefined();
    expect(stop?.forceConvergeReason).toBe('exploration_fatigue');
    expect(stop?.iteration).toBe(1);
    expect(stop?.maxIterations).toBe(10);
  });

  test('预算型收敛也有真实原因码（不被折叠成 max_turns）', async () => {
    const { result } = await drain(
      new ConvergeLoop('explore_budget_exhausted')
    );
    expect(result.reason).toBe('explore_budget_exhausted');
    // 2026-12-11（复查项）：相位与原因码同源 —— 此前借 'truncated'（相位消费方读成"输出被截断"）
    expect(result.phase).toBe('explore_budget_exhausted');

    const output = outputFor({
      reason: 'explore_budget_exhausted',
      forcedConvergeReason: 'explore_budget_exhausted',
      summary: 'S',
    });
    expect(output.suffix).toContain('预算上限');
    expect(output.suffix).not.toContain('探索类调用偏多');
    expect(output.finishReason).toBe('explore_budget_exhausted');
  });

  test('复用实例：state.iteration 随 run 归零（不再零轮收尾）', async () => {
    const loop = new ConvergeLoop('exploration_fatigue');
    await drain(loop);
    loop.beginRun();
    const second = await drain(loop);
    // 未复位时第二次 run 会在循环顶部直接命中残留的收敛标记 ⇒ 一条 reason 事件都没有
    expect(
      second.events.some((event) => event.type === 'reasoning_start')
    ).toBe(true);
    expect(second.result.iteration).toBe(1);
  });

  test('复查项 F：同轮两个守卫命中 ⇒ 首因生效，被压制的原因不丢失', async () => {
    const { result } = await drain(
      new ConvergeLoop(['explore_budget_exhausted', 'read_reexplore'])
    );
    // 停止时机/主归因仍由首因决定（先到先得不变）
    expect(result.reason).toBe('explore_budget_exhausted');
    // 相位同样只认首因（被压制的原因只进并列归因，不抢相位）
    expect(result.phase).toBe('explore_budget_exhausted');
    // 修复前：第二个原因只进日志，收尾 metadata 永远看不到它
    expect(result.superseded).toEqual(['read_reexplore']);

    const output = outputFor({
      reason: 'explore_budget_exhausted',
      forcedConvergeReason: 'explore_budget_exhausted',
      summary: 'S',
      superseded: result.superseded,
    });
    expect(output.finishReason).toBe('explore_budget_exhausted');
    expect(output.concurrentReasons).toContain('read_reexplore');
    // 主原因不进"并列"字段（它已在 finishReason）
    expect(output.concurrentReasons).not.toContain('explore_budget_exhausted');
  });

  test('复查项 F：非收敛原因不得借并列字段混入枚举', async () => {
    const output = outputFor({
      reason: 'exploration_fatigue',
      forcedConvergeReason: 'exploration_fatigue',
      summary: 'S',
      superseded: ['not_a_converge_reason'],
    });
    expect(output.concurrentReasons ?? []).not.toContain(
      'not_a_converge_reason' as never
    );
  });

  test('复查项 R3：收敛已请求但本段以更具体的终态收尾 ⇒ 不得改写成收敛', () => {
    for (const phase of ['completed', 'error'] as const) {
      const loop = new ConvergeLoop('exploration_fatigue');
      loop.simulateConvergeThenTerminal(phase);
      // 修复前：无条件按 forceConvergeReason 归因 ⇒ 正常完成的回合被记成"收敛"
      expect(loop.getTerminationReason()).toBe(phase);
    }
  });
});

interface FloodResult {
  reason: string;
  rounds: number;
  steerings: number;
}

/** 首轮一次性 130 次本地检索：一轮就跨过 60 软线与 120 硬线（真机"批量 grep"形态） */
class BudgetFloodLoop extends ReActLoop<
  { prompt: string },
  undefined,
  FloodResult
> {
  private rounds = 0;
  private steerings = 0;

  constructor() {
    super({ maxIterations: 30 });
  }

  protected async *reason(): AsyncGenerator<
    ReActEvent,
    ReasonResult<undefined>
  > {
    this.rounds += 1;
    const n = this.rounds === 1 ? 130 : 1;
    return {
      text: '',
      toolCalls: Array.from({ length: n }, (_, i) => ({
        id: `c${this.rounds}_${i}`,
        name: 'grep',
        input: { q: 'x' },
      })),
      finishReason: 'tool_calls',
    };
  }

  protected async *act(): AsyncGenerator<ReActEvent, ActResult> {
    return {
      results: [
        {
          toolCallId: 'c1_0',
          name: 'grep',
          status: 'success' as const,
        },
      ],
      allSucceeded: true,
      anyAborted: false,
    };
  }

  protected shouldContinue(): boolean {
    return true;
  }

  protected override async onSteering(entries: unknown[]): Promise<void> {
    this.steerings += entries.length;
  }

  protected finalize(state: ReActState): FloodResult {
    return {
      reason: this.getTerminationReason(),
      rounds: this.rounds,
      steerings: this.steerings,
    };
  }
}

describe('探索预算：软纠偏与硬收敛不得同轮发生（INV-EC-A5）', () => {
  test('一轮跨过软/硬线 ⇒ 先让模型看到软提示，再在下一轮收敛', async () => {
    const loop = new BudgetFloodLoop();
    const events: ReActEvent[] = [];
    const iterator = loop.run({ prompt: 'x' });
    let next = await iterator.next();
    while (!next.done) {
      events.push(next.value);
      next = await iterator.next();
    }
    const result = next.value as FloodResult;

    // 修复前：软提示刚入队就同轮 requestForceConverge ⇒ 收敛先于 steering 注入 ⇒
    // 模型从未看到提示（rounds=1 / steerings=0），用户只拿到"已按收敛策略收尾"。
    expect(result.steerings).toBe(1);
    expect(result.rounds).toBe(2);
    expect(result.reason).toBe('explore_budget_exhausted');
    expect(events.filter((e) => e.type === 'max_iterations')).toHaveLength(1);
  });
});
