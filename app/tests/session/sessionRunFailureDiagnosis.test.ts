import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  diagnoseFirstDivergentTurn,
  writeRunFailureDiagnosis,
  type RunTraceEventLike,
} from '@modules/session/kernel/SessionRunFailureDiagnosis';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function ev(
  seq: number,
  type: string,
  data: Record<string, unknown> = {}
): RunTraceEventLike {
  return { type, seq, time: seq, data };
}

describe('#2906 长任务失败时间二分定位', () => {
  test('多轮中第 k 轮工具异常导致最终失败 → 定位首次异常 turn/seq 与结构化证据', async () => {
    const events: RunTraceEventLike[] = [];
    let seq = 0;
    for (let turn = 1; turn <= 5; turn++) {
      events.push(ev(++seq, 'turn/start', { turn }));
      events.push(ev(++seq, 'user/message', { content: `u${turn}` }));
      events.push(
        ev(++seq, 'tool/result', {
          toolName: 'bash',
          toolCallId: `c${turn}`,
          isError: turn === 2,
          ...(turn === 2 ? { result: 'FAILED token=sk-secret123456' } : {}),
        })
      );
      events.push(ev(++seq, 'assistant/text', { content: `a${turn}` }));
      events.push(
        ev(++seq, 'turn/end', {
          turn,
          finishReason: turn === 5 ? 'error' : 'stop',
          terminationReason: turn === 5 ? 'error' : 'completed',
        })
      );
    }
    const diag = diagnoseFirstDivergentTurn('s-fail', events);
    expect(diag.failed).toBe(true);
    expect(diag.firstDivergentTurn).toBe(2);
    expect(diag.firstDivergentSeq).toBe(8);
    expect(diag.evidence).toMatchObject({
      kind: 'tool-error',
      turn: 2,
      toolName: 'bash',
      toolCallId: 'c2',
    });
    expect(diag.evidence?.message).not.toContain('sk-secret123456');
    expect(diag.comparisons).toBeLessThanOrEqual(3);
    expect(diag.turnCount).toBe(5);

    const dir = mkdtempSync(join(tmpdir(), 'run-diag-'));
    roots.push(dir);
    const out = join(dir, 'diagnosis.json');
    await writeRunFailureDiagnosis(out, diag);
    const parsed = JSON.parse(readFileSync(out, 'utf-8')) as typeof diag;
    expect(parsed.firstDivergentTurn).toBe(2);
    expect(parsed.evidence?.seq).toBe(8);
  });

  test('正常成功 run 不产生异常定位与失败标记', () => {
    const events: RunTraceEventLike[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', { content: 'hi' }),
      ev(3, 'assistant/text', { content: 'ok' }),
      ev(4, 'turn/end', {
        turn: 1,
        finishReason: 'stop',
        terminationReason: 'completed',
      }),
    ];
    const diag = diagnoseFirstDivergentTurn('s-ok', events);
    expect(diag.failed).toBe(false);
    expect(diag.firstDivergentTurn).toBeUndefined();
    expect(diag.evidence).toBeUndefined();
  });

  test('无 turn/start 的手工 trace 也能按事件合成回合并定位', () => {
    const events: RunTraceEventLike[] = [
      ev(1, 'user/message', { content: 'a' }),
      ev(2, 'tool/result', { isError: false }),
      ev(3, 'user/message', { content: 'b' }),
      ev(4, 'tool/result', { isError: true, toolName: 'grep' }),
    ];
    const diag = diagnoseFirstDivergentTurn('s-synthetic', events);
    expect(diag.failed).toBe(true);
    expect(diag.firstDivergentTurn).toBe(2);
    expect(diag.firstDivergentSeq).toBe(4);
    expect(diag.evidence?.kind).toBe('tool-error');
  });
});
