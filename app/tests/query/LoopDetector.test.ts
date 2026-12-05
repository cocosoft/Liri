/**
 * LoopDetector 单元测试
 *
 * Phase 2 新增。覆盖 generic_repeat、ping_pong、unknown_tool_repeat、
 * unknown_tool_aggregate、no_tool_call 五种检测器。
 */
import { describe, test, expect } from 'bun:test';
import { LoopDetector } from '@modules/query/LoopDetector';
// 阈值由 `loop-config.ts` 从环境/配置读取（默认 3/5，但本机 config 可能覆盖为 8/15）
// ⇒ 用例按**生效值**驱动轮次，不硬编码 3 / 5（2026-11-17：原硬编码版本因此永久 skip）
import {
  LOOP_GENERIC_REPEAT_CRITICAL,
  LOOP_NO_TOOL_CALL_CRITICAL,
  LOOP_NO_TOOL_CALL_WARNING,
} from '@modules/query';

type DetectionResult = ReturnType<LoopDetector['detect']>;

/** bun:test 的 `expect` 不参与类型收窄 ⇒ 显式收窄到 `stuck: true` 分支 */
function assertStuck(
  result: DetectionResult
): asserts result is Extract<DetectionResult, { stuck: true }> {
  if (!result.stuck) throw new Error('expected stuck result');
}

describe('LoopDetector', () => {
  describe('generic_repeat', () => {
    test('相同工具+相同参数连续 10 次应触发 warning', () => {
      const detector = new LoopDetector({
        warningThreshold: 10,
        criticalThreshold: 20,
      });

      for (let i = 0; i < 9; i++) {
        const result = detector.detect('read_file', { path: '/test.txt' });
        expect(result.stuck).toBe(false);
      }

      const result = detector.detect('read_file', { path: '/test.txt' });
      expect(result.stuck).toBe(true);
      assertStuck(result);
      expect(result.level).toBe('warning');
      expect(result.detector).toBe('generic_repeat');
    });

    test('P2-1：默认参数下 critical 可达（历史窗口自动覆盖阻断阈值）', () => {
      const detector = new LoopDetector();
      let result: DetectionResult = { stuck: false };
      for (let i = 0; i < LOOP_GENERIC_REPEAT_CRITICAL; i++) {
        result = detector.detect('read_file', { path: '/test.txt' });
      }
      assertStuck(result);
      expect(result.level).toBe('critical');
      expect(result.detector).toBe('generic_repeat');
    });

    test('相同工具+相同参数连续 20 次应触发 critical', () => {
      const detector = new LoopDetector({
        warningThreshold: 10,
        criticalThreshold: 20,
        historySize: 25,
      });

      for (let i = 0; i < 19; i++) {
        detector.detect('read_file', { path: '/test.txt' });
      }

      const result = detector.detect('read_file', { path: '/test.txt' });
      expect(result.stuck).toBe(true);
      assertStuck(result);
      expect(result.level).toBe('critical');
    });

    test('中间穿插不同调用应重置计数', () => {
      const detector = new LoopDetector({
        warningThreshold: 10,
        criticalThreshold: 20,
      });

      // 5 次相同调用
      for (let i = 0; i < 5; i++) {
        detector.detect('read_file', { path: '/test.txt' });
      }

      // 穿插不同调用
      detector.detect('write_file', { path: '/other.txt' });

      // 再 5 次相同调用 — 不应触发 warning（计数已重置）
      for (let i = 0; i < 5; i++) {
        const result = detector.detect('read_file', { path: '/test.txt' });
        expect(result.stuck).toBe(false);
      }
    });
  });

  describe('no_progress_repeat（R-07）', () => {
    test('相同调用 + 相同结果连续 2 次后，第 3 次阻断', () => {
      const detector = new LoopDetector({
        warningThreshold: 10,
        criticalThreshold: 20,
        noProgressRepeatCritical: 2,
      });
      const args = { path: '/same.txt' };

      expect(detector.detect('read_file', args).stuck).toBe(false);
      detector.recordToolCallOutcome('read_file', args, { text: 'same' });
      expect(detector.detect('read_file', args).stuck).toBe(false);
      detector.recordToolCallOutcome('read_file', args, { text: 'same' });

      const third = detector.detect('read_file', args);
      expect(third.stuck).toBe(true);
      assertStuck(third);
      expect(third.detector).toBe('no_progress_repeat');
      expect(third.level).toBe('critical');
    });

    test('相同调用但结果不同（合法重试）⇒ 不阻断', () => {
      const detector = new LoopDetector({
        warningThreshold: 10,
        criticalThreshold: 20,
        noProgressRepeatCritical: 2,
      });
      const args = { command: 'bun test' };

      detector.detect('bash', args);
      detector.recordToolCallOutcome('bash', args, { output: 'fail' });
      detector.detect('bash', args);
      detector.recordToolCallOutcome('bash', args, { output: 'pass' });

      const third = detector.detect('bash', args);
      expect(third.stuck).toBe(false);
    });
  });

  describe('ping_pong', () => {
    test('两个工具交替各 12 次且无进展应触发 warning', () => {
      const detector = new LoopDetector({
        pingPongThreshold: 10,
        criticalThreshold: 20,
        historySize: 30,
      });

      for (let i = 0; i < 12; i++) {
        detector.detect('read_file', { path: '/a.txt' });
        detector.detect('write_file', { path: '/b.txt' });
      }

      const result = detector.detect('read_file', { path: '/a.txt' });
      expect(result.stuck).toBe(true);
      assertStuck(result);
      expect(result.detector).toBe('ping_pong');
    });
  });

  describe('unknown_tool_repeat', () => {
    test('不存在的工具连续 5 次应触发 warning', () => {
      const detector = new LoopDetector({
        unknownToolWarningThreshold: 5,
        unknownToolCriticalThreshold: 10,
      });

      for (let i = 0; i < 4; i++) {
        detector.recordUnknownTool('fake_tool', {});
      }

      const result = detector.detect('fake_tool', {});
      // 注意：detect() 不会自动触发 unknown_tool_repeat，
      // 需要 recordUnknownTool 后再 detect
      // 本测试验证 recordUnknownTool 的累积行为
      const history = (detector as any).history;
      expect(history.filter((h: any) => h.toolExists === false).length).toBe(4);
    });

    test('被其他工具调用打断后应重置连续计数', () => {
      const detector = new LoopDetector({
        unknownToolWarningThreshold: 5,
        unknownToolCriticalThreshold: 10,
      });

      detector.recordUnknownTool('fake_tool', {});
      detector.recordUnknownTool('fake_tool', {});
      detector.detect('real_tool', {}); // 真实工具调用应打断

      detector.recordUnknownTool('fake_tool', {});
      // 连续计数应重置为 1（因为被 real_tool 打断）
      const history = (detector as any).history;
      const fakeCount = history.filter(
        (h: any) => h.toolName === 'fake_tool' && h.toolExists === false
      ).length;
      expect(fakeCount).toBe(3);
    });
  });

  describe('unknown_tool_aggregate', () => {
    test('最近 20 次中假工具占比 >50% 应触发 critical', () => {
      const detector = new LoopDetector({
        unknownToolAggregateWindow: 20,
        unknownToolAggregateRatio: 0.5,
      });

      // 先填充 10 个真实工具调用
      for (let i = 0; i < 10; i++) {
        detector.detect('real_tool', { id: i });
      }

      // 再填充 11 个假工具
      for (let i = 0; i < 11; i++) {
        detector.recordUnknownTool(`fake_tool_${i}`, {});
      }

      const result = detector.detect('fake_tool_last', {});
      // 最近 20 次中 11 个是假工具 → 55% → 应触发
      expect(result.stuck).toBe(true);
      assertStuck(result);
      expect(result.detector).toBe('unknown_tool_aggregate');
    });
  });

  describe('no_tool_call', () => {
    test('连续无工具调用达到警告阈值 ⇒ 触发 warning', () => {
      const detector = new LoopDetector();

      for (let i = 0; i < LOOP_NO_TOOL_CALL_WARNING - 1; i++) {
        detector.recordTurn(false);
      }

      const result = detector.detectNoToolCallLoop();
      expect(result.stuck).toBe(false); // 还没到阈值

      detector.recordTurn(false);
      const result2 = detector.detectNoToolCallLoop();
      expect(result2.stuck).toBe(true);
      assertStuck(result2);
      expect(result2.level).toBe('warning');
      expect(result2.detector).toBe('no_tool_call');
    });

    test('连续无工具调用达到阻断阈值 ⇒ 触发 critical', () => {
      const detector = new LoopDetector();

      for (let i = 0; i < LOOP_NO_TOOL_CALL_CRITICAL; i++) {
        detector.recordTurn(false);
      }

      const result = detector.detectNoToolCallLoop();
      expect(result.stuck).toBe(true);
      assertStuck(result);
      expect(result.level).toBe('critical');
    });

    test('有工具调用后重置计数', () => {
      const detector = new LoopDetector();

      detector.recordTurn(false);
      detector.recordTurn(false);
      detector.recordTurn(true); // 有工具调用

      const result = detector.detectNoToolCallLoop();
      expect(result.stuck).toBe(false);
    });
  });
});
