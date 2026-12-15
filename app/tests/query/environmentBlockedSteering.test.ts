/**
 * INV-EC-A5（S3/A5，2026-11-30）：**环境阻塞先纠偏、后收尾**。
 *
 * 修复前：连续环境阻塞的第 1 轮只计数，第 2 轮直接以「整轮失败 + 请用户重发」收口；
 * 模型在两次调用之间收不到任何「为什么被拦 / 该怎么改」的指令，只能换写法盲试
 * （真机 `session_mwk2fakzf30b34b448`：19 次安全拦截、3 次硬停）。
 *
 * 现在：未达上限前注入一次 steering（`source='orchestrator'` ⇒ 既有 `context/steering`
 * 红线落盘），下一轮 reason 前生效；同一连击只注入一次，`progress` 后额度复位；
 * 达到上限仍收尾（不无限重试）。
 */
import { describe, expect, test } from 'bun:test';
import { ReActLoop } from '@modules/query/ReActLoop';
import type {
  ActResult,
  ReasonResult,
  ReActEvent,
  ReActState,
  SteeringEntry,
} from '@modules/query/ReActLoop';

type RoundKind = 'blocked' | 'ok';

interface TestResult {
  phase: string;
  reason: string;
}

type Observed =
  | { kind: 'steering'; text: string; source: string }
  | { kind: 'event'; type: string };

class ScriptedLoop extends ReActLoop<
  { prompt: string },
  undefined,
  TestResult
> {
  private readonly script: RoundKind[];
  private reasonCount = 0;
  private actCount = 0;
  readonly observed: Observed[] = [];

  constructor(script: RoundKind[], maxConsecutiveBlockedTurns = 2) {
    super({
      maxIterations: 20,
      maxConsecutiveInvalidTurns: 3,
      maxConsecutiveBlockedTurns,
    });
    this.script = script;
  }

  protected override async onSteering(entries: SteeringEntry[]): Promise<void> {
    for (const entry of entries) {
      this.observed.push({
        kind: 'steering',
        text: entry.text,
        source: entry.source,
      });
    }
  }

  protected async *reason(): AsyncGenerator<
    ReActEvent,
    ReasonResult<undefined>
  > {
    if (this.reasonCount >= this.script.length) {
      return { text: 'done', toolCalls: [], finishReason: 'stop' };
    }
    this.reasonCount++;
    return {
      text: '',
      toolCalls: [
        {
          id: `call_${this.reasonCount}`,
          name: 'bash',
          input: { command: `probe ${this.reasonCount}` },
        },
      ],
      finishReason: 'tool_calls',
    };
  }

  protected async *act(): AsyncGenerator<ReActEvent, ActResult> {
    const kind = this.script[this.actCount] ?? 'ok';
    const id = `call_${this.actCount + 1}`;
    this.actCount++;
    if (kind === 'ok') {
      return {
        results: [{ toolCallId: id, name: 'bash', status: 'success' as const }],
        allSucceeded: true,
        anyAborted: false,
      };
    }
    return {
      results: [
        {
          toolCallId: id,
          name: 'bash',
          status: 'error' as const,
          error: '安全检查失败: 命令不在允许列表中 [rule=rule_whitelist]',
          failureKind: 'safety_blocked' as const,
        },
      ],
      allSucceeded: false,
      anyAborted: false,
    };
  }

  protected shouldContinue(
    _input: { prompt: string },
    result: ReasonResult<undefined>
  ): boolean {
    return result.toolCalls.length > 0;
  }

  protected finalize(state: ReActState): TestResult {
    return { phase: state.phase, reason: state.lastError ?? '' };
  }

  /** 跑完整条流并记录事件 / 注入顺序 */
  async runObserved(): Promise<TestResult> {
    const iterator = this.run({ prompt: 'go' });
    let step = await iterator.next();
    while (!step.done) {
      this.observed.push({ kind: 'event', type: step.value.type });
      step = await iterator.next();
    }
    return step.value;
  }
}

describe('INV-EC-A5 环境阻塞先纠偏后收尾', () => {
  test('连续 2 轮阻塞：第 1 轮注入 steering，第 2 轮才收尾', async () => {
    const loop = new ScriptedLoop(['blocked', 'blocked']);
    const result = await loop.runObserved();

    expect(result.phase).toBe('environment_blocked');

    const steering = loop.observed.filter((o) => o.kind === 'steering');
    expect(steering).toHaveLength(1);
    expect(steering[0]?.source).toBe('orchestrator');
    expect(steering[0]?.text).toContain('环境阻塞');
    // B20 P2-1：内联脚本/写失败给出明确改道（file_write 写脚本 + python <file>）
    expect(steering[0]?.text).toContain('file_write');
    expect(steering[0]?.text).toContain('python <file>');
    // 纠偏必须发生在收尾 error 事件**之前**（模型有机会改道）
    const steeringIndex = loop.observed.findIndex((o) => o.kind === 'steering');
    const firstErrorIndex = loop.observed.findIndex(
      (o) => o.kind === 'event' && o.type === 'error'
    );
    expect(steeringIndex).toBeGreaterThanOrEqual(0);
    expect(firstErrorIndex).toBeGreaterThan(steeringIndex);
  });

  test('阻塞后改道成功：只注入一次，连击清零、不终止', async () => {
    const loop = new ScriptedLoop(['blocked', 'ok']);
    const result = await loop.runObserved();

    expect(result.phase).not.toBe('environment_blocked');
    expect(loop.observed.filter((o) => o.kind === 'steering')).toHaveLength(1);
  });

  test('同一连击不重复注入（3 轮阻塞也只在第 1 轮注入一次）', async () => {
    const loop = new ScriptedLoop(['blocked', 'blocked', 'blocked'], 3);
    const result = await loop.runObserved();

    expect(result.phase).toBe('environment_blocked');
    expect(loop.observed.filter((o) => o.kind === 'steering')).toHaveLength(1);
  });

  test('阈值 0（禁用熔断）⇒ 不注入、不收尾', async () => {
    const loop = new ScriptedLoop(['blocked', 'blocked'], 0);
    const result = await loop.runObserved();

    expect(result.phase).not.toBe('environment_blocked');
    expect(loop.observed.filter((o) => o.kind === 'steering')).toHaveLength(0);
  });
});
