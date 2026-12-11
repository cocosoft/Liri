// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R1（2026-12-08）：探索疲劳判定。
 *
 * 真机 `session_mxene16h360a2fef4b`：判断题需要跨模块取证，第 8 轮即被判"探索疲劳"
 * 并收到"立即停止搜索"（5 次），模型 thinking 明确写还想确认事实。现口径：
 * - 窗口 12 轮、其中 ≥8 轮**重复探索**才可能触发（12 轮内不打扰）；
 * - 本轮已产出实质文字结论（≥200 字）⇒ 不算疲劳；
 * - 本轮有写类型工具 ⇒ 不算疲劳。
 *
 * 2026-12-12（真机 `session_mxj8qy66e02e6b018f`）：计数的口径由"探索轮"改为
 * "**重复**探索轮"（目标键已在窗口内出现过）—— 读新文件/新行段属信息增量，不判疲劳。
 */
import { describe, expect, it } from 'bun:test';
import { ReActLoop } from '@modules/query/ReActLoop';
import {
  buildExploreTargetKey,
  countRepeatedExploreRounds,
  isExploreFatigue,
  resolveFatigueProfile,
  resolveFatigueRecheckRounds,
} from '@modules/query/ReActLoop';
import type {
  ActResult,
  ExploreRoundSample,
  ReActEvent,
  ReActState,
  ReasonResult,
} from '@modules/query/ReActLoop';

/** `isExploreFatigue` 只看窗口长度 ⇒ 内容只需满足 `ExploreRoundSample` 形状 */
const windowOf = (exploreRounds: number, total = 12): ExploreRoundSample[] =>
  Array.from({ length: total }, (_, i) => ({
    explore: i < exploreRounds,
    targets: i < exploreRounds ? [`file:${i}.ts::`] : [],
  }));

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

  constructor() {
    super({ maxIterations: 40 });
  }

  protected async *reason(): AsyncGenerator<
    ReActEvent,
    ReasonResult<undefined>
  > {
    this.rounds += 1;
    // 2026-12-12：疲劳判据看**目标是否重复** ⇒ 每轮"同一个目标 + 一个新目标"
    //（重复占比 50%）。只重复同一个目标会在第 3 轮被 `no_progress` 抢先熔断，
    // 测不到疲劳路径；换文件属信息增量，见下方 `FreshTargetLoop`。
    return {
      text: '',
      toolCalls: [
        {
          id: `c${this.rounds}a`,
          name: 'grep',
          input: { pattern: 'same-pattern', searchPath: 'src' },
        },
        {
          id: `c${this.rounds}b`,
          name: 'grep',
          input: { pattern: `fresh-${this.rounds}`, searchPath: 'src' },
        },
      ],
      finishReason: 'tool_calls',
    };
  }

  protected async *act(): AsyncGenerator<ReActEvent, ActResult> {
    return {
      results: [
        {
          toolCallId: `c${this.rounds}a`,
          name: 'grep',
          status: 'success' as const,
        },
        {
          toolCallId: `c${this.rounds}b`,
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
 * 外部抓取为主、**探索目标重复**的循环（2026-12-12 适配"信息增量"判据）。
 *
 * 为什么每轮多一个参数变化的 `todo_write`：只重复同一个 `web_fetch` 会被 `no_progress`
 *（同轮签名 3 次）**抢先熔断**，测不到疲劳路径；带一个参数变化的非探索调用后轮签名不再
 * 相同，而探索目标始终是同一个 ⇒ 疲劳轮正常累计、外部画像（12/8）照常成立。
 */
class ExternalRepeatLoop extends ReActLoop<
  { prompt: string },
  undefined,
  FatigueOutcome
> {
  private rounds = 0;
  private steerings = 0;

  constructor() {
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
          id: `f${this.rounds}`,
          name: 'web_fetch',
          input: { url: 'https://example.com/same' },
        },
        {
          id: `t${this.rounds}`,
          name: 'todo_write',
          input: {
            todos: [{ content: `step ${this.rounds}`, status: 'pending' }],
          },
        },
      ],
      finishReason: 'tool_calls',
    };
  }

  protected async *act(): AsyncGenerator<ReActEvent, ActResult> {
    return {
      results: [
        {
          toolCallId: `f${this.rounds}`,
          name: 'web_fetch',
          status: 'success' as const,
        },
        {
          toolCallId: `t${this.rounds}`,
          name: 'todo_write',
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
      this.lastCalls = [
        { id: `e${this.rounds}`, name: 'web_fetch' },
        // 2026-12-12：参数变化的非探索调用 ⇒ 轮签名不同（不被 no_progress 抢先熔断），
        // 而探索目标仍是同一个 `url` ⇒ 疲劳轮照常累计。
        { id: `t${this.rounds}`, name: 'todo_write' },
      ];
      return {
        text: '',
        toolCalls: this.lastCalls.map((c) => ({
          ...c,
          input:
            c.name === 'web_fetch'
              ? { url: 'https://example.com/same' }
              : {
                  todos: [
                    { content: `step ${this.rounds}`, status: 'pending' },
                  ],
                },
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
      // 本地检索每轮都是新目标（信息增量）—— 只用于"探索构成反转"，不制造疲劳轮
      toolCalls: this.lastCalls.map((c, i) => ({
        ...c,
        input: { pattern: `p${this.rounds}_${i}`, searchPath: 'src' },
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

/**
 * 2026-12-12（真机 `session_mxj8qy66e02e6b018f`）：每轮读**新文件**的取证型循环。
 *
 * 该会话 6 个回合以 `exploration_fatigue` 收尾，但按新判据回放重复探索轮数为 0
 *（每轮读的都是窗口内没出现过的文件/行段）⇒ 属误伤。本类锁定"新目标不判疲劳"。
 */
class FreshTargetLoop extends ReActLoop<
  { prompt: string },
  undefined,
  FatigueOutcome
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
    return {
      text: '',
      toolCalls: [
        {
          id: `c${this.rounds}`,
          name: 'file_read',
          input: { file_path: `src/module_${this.rounds}.ts` },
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
          name: 'file_read',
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

describe('重复探索轮计数（2026-12-12：信息增量判据）', () => {
  it('同一个检索目标连续出现 ⇒ 从第 2 轮起计重复', () => {
    const key = 'grep:same-pattern:src';
    expect(
      countRepeatedExploreRounds([
        { explore: true, targets: [key] },
        { explore: true, targets: [key] },
        { explore: true, targets: [key] },
      ])
    ).toBe(2);
  });

  it('每轮都是新目标 ⇒ 0（新文件属信息增量，不判疲劳）', () => {
    expect(
      countRepeatedExploreRounds(
        Array.from({ length: 20 }, (_, i) => ({
          explore: true,
          targets: [`file:src/module_${i}.ts::`],
        }))
      )
    ).toBe(0);
  });

  it('同一文件的不同行段（offset/limit）⇒ 0（增量阅读，不是重复）', () => {
    expect(
      countRepeatedExploreRounds([
        { explore: true, targets: ['file:a.ts:1:2000'] },
        { explore: true, targets: ['file:a.ts:2001:2000'] },
        { explore: true, targets: ['file:a.ts:4001:2000'] },
      ])
    ).toBe(0);
  });

  it('目标不可识别 / 非探索轮 ⇒ 不计', () => {
    expect(
      countRepeatedExploreRounds([
        { explore: true, targets: [] },
        { explore: false, targets: ['file:a.ts::'] },
        { explore: true, targets: [] },
      ])
    ).toBe(0);
  });
});

describe('buildExploreTargetKey（目标键口径）', () => {
  it('file_read 纳入 file_path + 行段', () => {
    expect(
      buildExploreTargetKey({
        name: 'file_read',
        input: { file_path: 'src/a.ts', offset: 1, limit: 100 },
      })
    ).toBe('file:src/a.ts:1:100');
  });

  it('grep 纳入 pattern + 搜索路径；glob 同口径', () => {
    expect(
      buildExploreTargetKey({
        name: 'grep',
        input: { pattern: 'foo', searchPath: 'src' },
      })
    ).toBe('grep:foo:src');
    expect(
      buildExploreTargetKey({
        name: 'glob',
        input: { pattern: '**/*.ts' },
      })
    ).toBe('glob:**/*.ts:');
  });

  it('只读 shell 用折叠空白后的命令文本作键', () => {
    expect(
      buildExploreTargetKey({
        name: 'bash',
        input: { command: 'git   log   -n 20' },
      })
    ).toBe('bash:git log -n 20');
  });

  it('参数缺失 / 未知工具 ⇒ null（不参与重复判定）', () => {
    expect(buildExploreTargetKey({ name: 'grep', input: {} })).toBeNull();
    expect(buildExploreTargetKey({ name: 'todo_write', input: {} })).toBeNull();
  });
});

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
    const loop = new ExternalRepeatLoop();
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

  it('每轮读新文件 ⇒ 不判疲劳（跑到轮次上限、零 steering）', async () => {
    const loop = new FreshTargetLoop();
    const iterator = loop.run({ prompt: 'x' });
    let next = await iterator.next();
    while (!next.done) next = await iterator.next();
    const result = next.value as FatigueOutcome;

    // 30 轮全是新文件（无一轮重复）⇒ 疲劳不触发；只能在 maxIterations 处收尾
    expect(result.rounds).toBe(30);
    expect(result.steerings).toBe(0);
    expect(result.reason).toBe('max_turns');
    expect(result.phase).toBe('truncated');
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
