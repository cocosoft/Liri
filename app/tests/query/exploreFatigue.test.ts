// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R1（2026-12-08）：探索疲劳判定。
 *
 * 真机 `session_mxene16h360a2fef4b`：判断题需要跨模块取证，第 8 轮即被判"探索疲劳"
 * 并收到"立即停止搜索"（5 次），模型 thinking 明确写还想确认事实。现口径：
 * - 窗口 12 轮、其中 ≥8 轮探索才可能触发（12 轮内不打扰）；
 * - 本轮已产出实质文字结论（≥200 字）⇒ 不算疲劳；
 * - 本轮有写类型工具 ⇒ 不算疲劳。
 */
import { describe, expect, it } from 'bun:test';
import { ReActLoop } from '@modules/query/ReActLoop';
import {
  isExploreFatigue,
  resolveFatigueProfile,
  resolveFatigueRecheckRounds,
} from '@modules/query/ReActLoop';
import type {
  ActResult,
  ReActEvent,
  ReActState,
  ReasonResult,
} from '@modules/query/ReActLoop';

const windowOf = (exploreRounds: number, total = 12): boolean[] =>
  Array.from({ length: total }, (_, i) => i < exploreRounds);

describe('isExploreFatigue（R1）', () => {
  it('11 轮内不触发（窗口未满）', () => {
    expect(
      isExploreFatigue({
        exploreWindow: windowOf(11, 11),
        fatigueRounds: 11,
        roundHasProductive: false,
        roundHasSubstantiveText: false,
      })
    ).toBe(false);
  });

  it('12 轮且 ≥8 轮探索、无产出 ⇒ 触发', () => {
    expect(
      isExploreFatigue({
        exploreWindow: windowOf(8),
        fatigueRounds: 8,
        roundHasProductive: false,
        roundHasSubstantiveText: false,
      })
    ).toBe(true);
  });

  it('本轮已给出实质文字结论 ⇒ 不触发（阶段结论即进展）', () => {
    expect(
      isExploreFatigue({
        exploreWindow: windowOf(12),
        fatigueRounds: 12,
        roundHasProductive: false,
        roundHasSubstantiveText: true,
      })
    ).toBe(false);
  });

  it('本轮有写类型工具 ⇒ 不触发', () => {
    expect(
      isExploreFatigue({
        exploreWindow: windowOf(12),
        fatigueRounds: 12,
        roundHasProductive: true,
        roundHasSubstantiveText: false,
      })
    ).toBe(false);
  });

  it('C9：显式窗口/占比覆盖生效（本地取证画像 20/14）', () => {
    // 19 轮未满本地窗口 ⇒ 不触发
    expect(
      isExploreFatigue({
        exploreWindow: windowOf(19, 19),
        fatigueRounds: 19,
        roundHasProductive: false,
        roundHasSubstantiveText: false,
        window: 20,
        ratio: 14,
      })
    ).toBe(false);
    // 20 轮里 13 轮探索（<14）⇒ 不触发
    expect(
      isExploreFatigue({
        exploreWindow: windowOf(13, 20),
        fatigueRounds: 13,
        roundHasProductive: false,
        roundHasSubstantiveText: false,
        window: 20,
        ratio: 14,
      })
    ).toBe(false);
    // 20 轮里 14 轮探索 ⇒ 触发
    expect(
      isExploreFatigue({
        exploreWindow: windowOf(14, 20),
        fatigueRounds: 14,
        roundHasProductive: false,
        roundHasSubstantiveText: false,
        window: 20,
        ratio: 14,
      })
    ).toBe(true);
  });
});

describe('resolveFatigueProfile（C9：按探索构成分层）', () => {
  it('本地取证为主（含全本地）⇒ 20/14', () => {
    expect(
      resolveFatigueProfile({ externalExploreCalls: 0, localExploreCalls: 20 })
    ).toEqual({ window: 20, ratio: 14 });
    // 恰好一半不算"外部过半"
    expect(
      resolveFatigueProfile({ externalExploreCalls: 6, localExploreCalls: 6 })
    ).toEqual({ window: 20, ratio: 14 });
  });

  it('外部抓取过半 ⇒ 维持 12/8', () => {
    expect(
      resolveFatigueProfile({ externalExploreCalls: 13, localExploreCalls: 1 })
    ).toEqual({ window: 12, ratio: 8 });
  });

  it('无任何探索计数 ⇒ 默认 20/14（与"非外部为主"同口径，不返回 0 窗口）', () => {
    expect(
      resolveFatigueProfile({ externalExploreCalls: 0, localExploreCalls: 0 })
    ).toEqual({ window: 20, ratio: 14 });
  });
});

interface FatigueOutcome {
  reason: string;
  phase: string;
  rounds: number;
  steerings: number;
}

/** 每轮都只做检索、从不落盘也不给结论的最小循环（真机"一直查"形态） */
class ExploreOnlyLoop extends ReActLoop<
  { prompt: string },
  undefined,
  FatigueOutcome
> {
  private rounds = 0;
  private steerings = 0;

  constructor(private readonly toolName: 'grep' | 'web_fetch' = 'grep') {
    super({ maxIterations: 40 });
  }

  protected async *reason(): AsyncGenerator<
    ReActEvent,
    ReasonResult<undefined>
  > {
    this.rounds += 1;
    return {
      text: '',
      toolCalls: [
        {
          id: `c${this.rounds}`,
          name: this.toolName,
          input: { q: `q${this.rounds}` },
        },
      ],
      finishReason: 'tool_calls',
    };
  }

  protected async *act(): AsyncGenerator<ReActEvent, ActResult> {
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

  protected override async onSteering(entries: unknown[]): Promise<void> {
    this.steerings += entries.length;
  }

  protected finalize(state: ReActState): FatigueOutcome {
    return {
      reason: this.getTerminationReason(),
      phase: state.phase,
      rounds: this.rounds,
      steerings: this.steerings,
    };
  }
}

/**
 * 前 12 轮外部抓取（12/8 画像 ⇒ 第 12 轮软提示），随后转向**本地批量检索**
 * ⇒ 累计 local 反超 external（第 14 轮一次 15 个 grep）。
 * 用于锁定"提示后沿用冻结画像"（C9 自检补口）。
 */
class ProfileFlipLoop extends ReActLoop<
  { prompt: string },
  undefined,
  FatigueOutcome
> {
  private rounds = 0;
  private steerings = 0;
  private lastCalls: { id: string; name: string }[] = [];

  constructor() {
    super({ maxIterations: 40 });
  }

  protected async *reason(): AsyncGenerator<
    ReActEvent,
    ReasonResult<undefined>
  > {
    this.rounds += 1;
    if (this.rounds <= 12) {
      this.lastCalls = [{ id: `e${this.rounds}`, name: 'web_fetch' }];
      return {
        text: '',
        toolCalls: this.lastCalls.map((c) => ({
          ...c,
          input: { url: `u${this.rounds}` },
        })),
        finishReason: 'tool_calls',
      };
    }
    const count = this.rounds === 14 ? 15 : 1;
    this.lastCalls = Array.from({ length: count }, (_, i) => ({
      id: `l${this.rounds}_${i}`,
      name: 'grep',
    }));
    return {
      text: '',
      toolCalls: this.lastCalls.map((c, i) => ({
        ...c,
        input: { q: `q${this.rounds}_${i}` },
      })),
      finishReason: 'tool_calls',
    };
  }

  protected async *act(): AsyncGenerator<ReActEvent, ActResult> {
    return {
      results: this.lastCalls.map((c) => ({
        toolCallId: c.id,
        name: c.name,
        status: 'success' as const,
      })),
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

  protected finalize(state: ReActState): FatigueOutcome {
    return {
      reason: this.getTerminationReason(),
      phase: state.phase,
      rounds: this.rounds,
      steerings: this.steerings,
    };
  }
}

describe('探索疲劳：软提示后的快速复核（2026-12-11 方案）', () => {
  it('本地只读：第 20 轮软提示后，再纯检索 4 轮即收敛（C9：窗口 20/14）', async () => {
    const loop = new ExploreOnlyLoop();
    const iterator = loop.run({ prompt: 'x' });
    let next = await iterator.next();
    while (!next.done) next = await iterator.next();
    const result = next.value as FatigueOutcome;

    // 20（本地取证画像的窗口积满 + 软提示）+ 4（复核窗口）⇒ 第 24 轮收敛
    expect(result.rounds).toBe(24);
    expect(result.steerings).toBe(1);
    expect(result.reason).toBe('exploration_fatigue');
    expect(result.phase).toBe('exploration_fatigue');
  });

  it('外部抓取为主 ⇒ 复核缩短为 3 轮（第 15 轮收敛）', async () => {
    const loop = new ExploreOnlyLoop('web_fetch');
    const iterator = loop.run({ prompt: 'x' });
    let next = await iterator.next();
    while (!next.done) next = await iterator.next();
    const result = next.value as FatigueOutcome;

    // 第 12 轮软提示（此时外部探索 12 次 > 本地 0 ⇒ 上限 3）；
    // 第 14 轮外部达 `EXPLORE_BUDGET=14` 会先发一条预算软提示（故 steerings=2）。
    expect(result.rounds).toBe(15);
    expect(result.reason).toBe('exploration_fatigue');
    expect(result.steerings).toBeGreaterThanOrEqual(1);
  });

  it('提示后探索构成反转（外部→本地）不改尺子：仍按冻结画像收敛', async () => {
    // 2026-12-12（自检补口）：第 12 轮以 12/8 画像发提示后，第 13–14 轮改用本地批量检索
    // ⇒ 累计 local 反超 external。若复核期**重算**画像会切到 20/14，而窗口总长 <20 ⇒
    // `isExploreFatigue` 恒假 ⇒ 已发提示的强制收敛被拖到第 20 轮（突破"最多再给 3 轮"的承诺）。
    const loop = new ProfileFlipLoop();
    const iterator = loop.run({ prompt: 'x' });
    let next = await iterator.next();
    while (!next.done) next = await iterator.next();
    const result = next.value as FatigueOutcome;

    expect(result.rounds).toBe(15);
    expect(result.reason).toBe('exploration_fatigue');
  });
});

describe('resolveFatigueRecheckRounds（外部抓取为主 ⇒ 3，否则 4）', () => {
  it('本地取证为主（含全本地）⇒ 4 轮', () => {
    expect(
      resolveFatigueRecheckRounds({
        externalExploreCalls: 0,
        localExploreCalls: 12,
      })
    ).toBe(4);
    expect(
      resolveFatigueRecheckRounds({
        externalExploreCalls: 5,
        localExploreCalls: 7,
      })
    ).toBe(4);
  });

  it('外部抓取过半 ⇒ 3 轮', () => {
    expect(
      resolveFatigueRecheckRounds({
        externalExploreCalls: 13,
        localExploreCalls: 1,
      })
    ).toBe(3);
    // 恰好一半**不**算“过半”（避免边界抖动）
    expect(
      resolveFatigueRecheckRounds({
        externalExploreCalls: 6,
        localExploreCalls: 6,
      })
    ).toBe(4);
  });

  it('无任何探索计数 ⇒ 默认 4（理论边界，不得除零/返回 0）', () => {
    expect(
      resolveFatigueRecheckRounds({
        externalExploreCalls: 0,
        localExploreCalls: 0,
      })
    ).toBe(4);
  });
});
