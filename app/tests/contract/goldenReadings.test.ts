/**
 * L3 golden 回归 —— 六读数单测 + 四标本基线自证（S5）
 *
 * 上位方案：`dev_docs/20261130/长链路执行治理体系-方案.md` §4.2。
 *
 * 两类断言：
 *  1. **纯函数口径**：每个读数用合成事件做正/负向用例（不依赖真实数据）；
 *  2. **四标本自证**：从 `.trae/fixtures/golden/**` 回放骨架，断言
 *     · 读数未相对 `.trae/architecture/golden-readings-baseline.json` 退化；
 *     · 两条硬契约：args 空对象率 = 0（INV-EC-O1）、aborted 归因率 = 100%（INV-EC-C1/C2）。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  compareReadings,
  computeReadings,
  goldenContractProblems,
  normalizeEvents,
  type GoldenEvent,
  type SpecimenReadings,
} from '../../../scripts/lib/goldenReadings';
import { GOLDEN_SPECIMENS } from '../../../scripts/lib/goldenSpecimens';

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..');
const FIXTURES_ROOT = join(REPO_ROOT, '.trae', 'fixtures', 'golden');
const BASELINE_PATH = join(
  REPO_ROOT,
  '.trae',
  'architecture',
  'golden-readings-baseline.json'
);

function ev(partial: GoldenEvent): GoldenEvent {
  return { ...partial };
}

describe('六读数口径', () => {
  test('awaiting_approval 轮数：只数 terminationReason', () => {
    const readings = computeReadings([
      ev({ t: 'turn/end', turn: 1, tr: 'awaiting_approval' }),
      ev({ t: 'turn/end', turn: 2, tr: 'awaiting_approval' }),
      ev({ t: 'turn/end', turn: 3, tr: 'completed' }),
      ev({ t: 'turn/end', turn: 4 }),
    ]);
    expect(readings.awaitingApprovalTurns).toBe(2);
  });

  test('安全拦截率：safety_blocked + permission_denied，排除 tool_error / not_found', () => {
    const readings = computeReadings([
      ev({ t: 'tool/result', e: 1, fk: 'safety_blocked' }),
      ev({ t: 'tool/result', e: 1, fk: 'permission_denied' }),
      ev({ t: 'tool/result', e: 1, fk: 'tool_error' }),
      ev({ t: 'tool/result', e: 0, fk: 'not_found' }),
      ev({ t: 'tool/result', e: 0 }),
    ]);
    expect(readings.safetyInterception).toEqual({ count: 2, total: 5 });
  });

  test('compaction.applied 率：phase=done 才算 applied；failed/truncated 不算', () => {
    const readings = computeReadings([
      ev({ t: 'context/compaction', ph: 'done' }),
      ev({ t: 'context/compaction', ph: 'failed', rs: 'no_effect' }),
      ev({ t: 'context/compaction', ph: 'truncated' }),
      ev({ t: 'context/compaction', ph: 'start' }),
    ]);
    expect(readings.compactionApplied).toEqual({ count: 1, total: 4 });
  });

  test('无压缩事件 ⇒ applied 读数 N/A（total=0，不得冒充 0%）', () => {
    const readings = computeReadings([ev({ t: 'turn/end', tr: 'completed' })]);
    expect(readings.compactionApplied).toEqual({ count: 0, total: 0 });
  });

  test('aborted 归因：用户新消息 / 系统关停 / 预算 = 已知；无意图 = 未知', () => {
    const readings = computeReadings([
      // 轮 1：用户新消息 ⇒ user
      ev({ t: 'turn/start', turn: 1 }),
      ev({ t: 'user/message' }),
      ev({ t: 'turn/end', turn: 1, tr: 'aborted' }),
      // 轮 2：系统关停 ⇒ system
      ev({ t: 'turn/start', turn: 2 }),
      ev({
        t: 'state/transition',
        from: 'running',
        to: 'idle',
        rs: 'systemShutdown',
      }),
      ev({ t: 'turn/end', turn: 2, tr: 'aborted' }),
      // 轮 3：预算 steering ⇒ budget
      ev({ t: 'turn/start', turn: 3 }),
      ev({ t: 'context/steering', src: 'budget' }),
      ev({ t: 'turn/end', turn: 3, tr: 'aborted' }),
      // 轮 4：无任何意图事件 ⇒ unknown
      ev({ t: 'turn/start', turn: 4 }),
      ev({ t: 'assistant/thinking' }),
      ev({ t: 'turn/end', turn: 4, tr: 'aborted' }),
    ]);
    expect(readings.abortedAttribution).toEqual({ count: 3, total: 4 });
  });

  test('args 空参：只数 args 对象且字段数为 0；args 缺失不算兜底', () => {
    const readings = computeReadings([
      ev({ t: 'assistant/tool_call', n: 'bash', ac: 2 }),
      ev({ t: 'assistant/tool_call', n: 'todo_write', ac: 0 }),
      ev({ t: 'assistant/tool_call', n: 'no_arg_tool' }),
    ]);
    expect(readings.argsEmpty).toEqual({ count: 1, total: 2 });
  });

  test('isError 一致率：标志与 failureKind 语义必须同向', () => {
    const readings = computeReadings([
      // 一致：错误标志 + 错误分型
      ev({ t: 'tool/result', e: 1, fk: 'tool_error' }),
      // 一致：非错误 + 非错误分型
      ev({ t: 'tool/result', e: 0, fk: 'not_found' }),
      ev({ t: 'tool/result', e: 0, fk: 'expected_nonzero_exit' }),
      // 一致：无失败标记
      ev({ t: 'tool/result', e: 0 }),
      // 不一致：错误标志但无分型（历史遗留）
      ev({ t: 'tool/result', e: 1 }),
      // 不一致：未标错误但分型是错误
      ev({ t: 'tool/result', e: 0, fk: 'safety_blocked' }),
    ]);
    expect(readings.isErrorConsistency).toEqual({ count: 4, total: 6 });
  });
});

describe('基线棘轮比对', () => {
  function readings(partial: Partial<SpecimenReadings>): SpecimenReadings {
    return {
      awaitingApprovalTurns: 0,
      safetyInterception: { count: 0, total: 1 },
      compactionApplied: { count: 0, total: 1 },
      abortedAttribution: { count: 0, total: 1 },
      argsEmpty: { count: 0, total: 1 },
      isErrorConsistency: { count: 1, total: 1 },
      ...partial,
    };
  }

  test('只许降的读数：变大即退化，变小通过', () => {
    const baseline = readings({ awaitingApprovalTurns: 5 });
    expect(
      compareReadings('s', readings({ awaitingApprovalTurns: 6 }), baseline)
    ).toHaveLength(1);
    expect(
      compareReadings('s', readings({ awaitingApprovalTurns: 4 }), baseline)
    ).toHaveLength(0);
  });

  test('只许升的读数：变小即退化', () => {
    const baseline = readings({
      isErrorConsistency: { count: 4, total: 5 },
    });
    const regressions = compareReadings(
      's',
      readings({ isErrorConsistency: { count: 3, total: 5 } }),
      baseline
    );
    expect(regressions.map((r) => r.key)).toEqual(['isErrorConsistency']);
  });

  test('比例用交叉相乘精确比较（16/1123 与 32/2246 视为相等）', () => {
    const baseline = readings({
      safetyInterception: { count: 16, total: 1123 },
    });
    expect(
      compareReadings(
        's',
        readings({ safetyInterception: { count: 32, total: 2246 } }),
        baseline
      )
    ).toHaveLength(0);
  });

  test('分母为 0：基线无样本不算退化；基线有样本而当前无样本算退化', () => {
    const noSample = readings({ compactionApplied: { count: 0, total: 0 } });
    expect(compareReadings('s', noSample, noSample)).toHaveLength(0);

    const hasSample = readings({
      compactionApplied: { count: 0, total: 2 },
    });
    const regressions = compareReadings('s', noSample, hasSample);
    expect(regressions.map((r) => r.key)).toEqual(['compactionApplied']);
  });
});

describe('硬契约断言（基线不豁免）', () => {
  const base: SpecimenReadings = {
    awaitingApprovalTurns: 0,
    safetyInterception: { count: 0, total: 1 },
    compactionApplied: { count: 0, total: 1 },
    abortedAttribution: { count: 1, total: 1 },
    argsEmpty: { count: 0, total: 1 },
    isErrorConsistency: { count: 1, total: 1 },
  };

  test('args 空对象 ⇒ 违规（INV-EC-O1）', () => {
    const problems = goldenContractProblems('s', {
      ...base,
      argsEmpty: { count: 1, total: 10 },
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('INV-EC-O1');
  });

  test('aborted 归因不完整 ⇒ 违规（INV-EC-C1/C2）', () => {
    const problems = goldenContractProblems('s', {
      ...base,
      abortedAttribution: { count: 1, total: 2 },
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('INV-EC-C1/C2');
  });

  test('全部满足 ⇒ 无问题', () => {
    expect(goldenContractProblems('s', base)).toEqual([]);
  });
});

describe('骨架归一化（脱敏）', () => {
  test('正文 / 参数值 / 结果 / 消息 ID / 路径不入骨架', () => {
    const normalized = normalizeEvents([
      {
        type: 'assistant/tool_call',
        seq: 1,
        data: {
          toolCallId: 'call_secret',
          name: 'bash',
          args: { command: 'dir E:\\secret', cwd: 'C:\\Users\\secret' },
          messageId: 'msg-secret',
        },
      },
      {
        type: 'tool/result',
        seq: 2,
        data: {
          toolCallId: 'call_secret',
          result: 'SECRET-CONTENT',
          isError: true,
          failureKind: 'safety_blocked',
          messageId: 'msg-secret',
        },
      },
      {
        type: 'user/message',
        seq: 3,
        data: { content: 'SECRET-USER', messageId: 'msg-secret' },
      },
    ]);

    expect(normalized).toEqual([
      { t: 'assistant/tool_call', s: 1, id: 'c1', n: 'bash', ac: 2 },
      { t: 'tool/result', s: 2, id: 'c1', e: 1, fk: 'safety_blocked' },
      { t: 'user/message', s: 3 },
    ]);
    const text = JSON.stringify(normalized);
    for (const secret of [
      'SECRET',
      'E:\\\\secret',
      'C:\\\\Users',
      'call_secret',
      'msg-secret',
    ]) {
      expect(text.includes(secret)).toBe(false);
    }
  });
});

describe('四标本自证（fixtures + 基线）', () => {
  interface BaselineFile {
    specimens: Record<string, SpecimenReadings>;
  }

  test('fixtures 与基线齐全且可解析', () => {
    expect(existsSync(BASELINE_PATH)).toBe(true);
    const baseline = JSON.parse(
      readFileSync(BASELINE_PATH, 'utf8')
    ) as BaselineFile;
    for (const spec of GOLDEN_SPECIMENS) {
      const dir = join(FIXTURES_ROOT, spec.name);
      expect(existsSync(join(dir, 'meta.json'))).toBe(true);
      expect(existsSync(join(dir, 'events.jsonl'))).toBe(true);
      expect(baseline.specimens[spec.name]).toBeDefined();
    }
  });

  test('六读数不相对基线退化 + 两条硬契约成立', () => {
    const baseline = JSON.parse(
      readFileSync(BASELINE_PATH, 'utf8')
    ) as BaselineFile;
    for (const spec of GOLDEN_SPECIMENS) {
      const dir = join(FIXTURES_ROOT, spec.name);
      const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as {
        specimen: string;
        eventCount: number;
      };
      const events = readFileSync(join(dir, 'events.jsonl'), 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as GoldenEvent);

      expect(meta.specimen).toBe(spec.name);
      expect(events.length).toBe(meta.eventCount);

      const readings = computeReadings(events);
      expect(
        compareReadings(spec.name, readings, baseline.specimens[spec.name]!)
      ).toEqual([]);

      // INV-EC-O1：模型可见参数不得以空对象兜底
      expect(readings.argsEmpty.count).toBe(0);
      // INV-EC-C1/C2：每个 aborted 轮都必须可归因
      expect(readings.abortedAttribution.count).toBe(
        readings.abortedAttribution.total
      );
    }
  });

  test('标本仍在覆盖各自的契约面（防止 fixtures 退化成空样本）', () => {
    const read = (name: string): SpecimenReadings => {
      const events = readFileSync(
        join(FIXTURES_ROOT, name, 'events.jsonl'),
        'utf8'
      )
        .split(/\r?\n/)
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as GoldenEvent);
      return computeReadings(events);
    };

    expect(read('golden-approval-dense').awaitingApprovalTurns).toBeGreaterThan(
      0
    );
    expect(
      read('golden-gate-friction').safetyInterception.count
    ).toBeGreaterThan(0);
    expect(
      read('golden-compaction-edge').compactionApplied.total
    ).toBeGreaterThan(0);
    expect(
      read('golden-abort-preempt').abortedAttribution.total
    ).toBeGreaterThan(0);
  });
});
