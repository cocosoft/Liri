/**
 * FileIOLoopDetector 单元测试
 *
 * Phase 2 新增。覆盖读循环、写循环、跨文件交替循环、分页重置。
 *
 * 2026-09-29：工具名对齐**真实注册名**（read_file→file_read、write_file→file_write）。
 * 此前用 CC 旧名 ⇒ 检测器**不追踪**它们 ⇒ 计数从不递增 ⇒ 4 例断言**空过**（"warning=false" 恒真），
 * 而要求"应触发"的 4 例则长期失败（D-12）。
 *
 * 2026-11-10：修正「跨文件交替」用例的**过期期望** —— 2026-11-08 起窗口重复的**内容读**
 * （`file_read`）已降级为 warning（重复读无副作用；整批 blocked 会掐断合法读回，真机
 * `pdca_mw7upzeh`）。原用例仍断言 `blocked=true` ⇒ 长期红。现分别断言内容读=warning、
 * 检索类读（`glob`）=blocked 两条分支。
 */
import { describe, test, expect } from 'bun:test';
import { FileIOLoopDetector } from '@modules/query/FileIOLoopDetector';

describe('FileIOLoopDetector', () => {
  describe('读循环检测', () => {
    test('连续读同一文件 3 次应触发 warning', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      detector.checkBeforeAccess('file_read', '/test.txt');
      detector.checkBeforeAccess('file_read', '/test.txt');

      const result = detector.checkBeforeAccess('file_read', '/test.txt');
      expect(result.warning).toBe(true);
      expect(result.blocked).toBe(false);
    });

    test('连续读同一文件 4 次应触发 block', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      detector.checkBeforeAccess('file_read', '/test.txt');
      detector.checkBeforeAccess('file_read', '/test.txt');
      detector.checkBeforeAccess('file_read', '/test.txt');

      const result = detector.checkBeforeAccess('file_read', '/test.txt');
      expect(result.blocked).toBe(true);
      expect(result.warning).toBe(false);
    });

    test('读取不同文件应重置计数', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      detector.checkBeforeAccess('file_read', '/test.txt');
      detector.checkBeforeAccess('file_read', '/test.txt');
      detector.checkBeforeAccess('file_read', '/other.txt');

      const result = detector.checkBeforeAccess('file_read', '/test.txt');
      expect(result.warning).toBe(false);
      expect(result.blocked).toBe(false);
    });

    test('分页读取（不同 offset/limit）不计为重复', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      detector.checkBeforeAccess('file_read', '/test.txt', 0, 100);
      detector.checkBeforeAccess('file_read', '/test.txt', 100, 100);

      const result = detector.checkBeforeAccess(
        'file_read',
        '/test.txt',
        200,
        100
      );
      expect(result.warning).toBe(false);
      expect(result.blocked).toBe(false);
    });
  });

  describe('写循环检测', () => {
    test('连续写同一文件 4 次应触发 block', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      detector.checkBeforeAccess('file_write', '/test.txt');
      detector.checkBeforeAccess('file_write', '/test.txt');
      detector.checkBeforeAccess('file_write', '/test.txt');

      const result = detector.checkBeforeAccess('file_write', '/test.txt');
      expect(result.blocked).toBe(true);
    });

    // R2（2026-12-08）：`append=true` 是分节追加（骨架 + 逐章），不是重复覆盖
    test('连续 append 同一文件不告警（分节追加是正常产出）', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      for (let i = 0; i < 5; i++) {
        const result = detector.checkBeforeAccess(
          'file_write',
          '/report.md',
          undefined,
          undefined,
          undefined,
          true
        );
        expect(result.warning).toBe(false);
        expect(result.blocked).toBe(false);
      }
    });

    test('append 不打断"整文件覆盖"的连续写计数', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });
      detector.checkBeforeAccess('file_write', '/a.md');
      detector.checkBeforeAccess('file_write', '/a.md');
      // append 不计入，也不清零已有计数
      detector.checkBeforeAccess(
        'file_write',
        '/a.md',
        undefined,
        undefined,
        undefined,
        true
      );
      const third = detector.checkBeforeAccess('file_write', '/a.md');
      expect(third.warning).toBe(true);
    });
  });

  /**
   * 跨文件交替重复（口径沿革）：
   * - 2026-10-31：只认「**同一目标**在窗口内重复 ≥ 阈值」，交替访问不同目标本身不算循环；
   * - 2026-11-08（真机 `pdca_mw7upzeh`）：窗口重复命中时，**内容读**（`file_read`）降级为
   *   warning（重复读无副作用，整批 blocked 会掐断合法的读回），**检索类读**（`glob`/`grep`）
   *   仍为 blocked。
   *
   * ⇒ 本组用例覆盖上述两条分支；「连续读第 4 次必拦」由上方「读循环检测」覆盖。
   */
  describe('跨文件交替重复（2026-10-31 / 2026-11-08 口径）', () => {
    test('交替读同一文件、窗口内第 4 次 ⇒ warning（内容读不阻断）', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      for (let i = 0; i < 3; i++) {
        detector.checkBeforeAccess('file_read', '/a.txt');
        detector.checkBeforeAccess('file_read', '/b.txt');
      }

      const result = detector.checkBeforeAccess('file_read', '/a.txt');
      expect(result.warning).toBe(true);
      expect(result.blocked).toBe(false);
    });

    test('交替检索（glob 同 pattern）窗口内第 4 次 ⇒ block（检索类读仍阻断）', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      for (let i = 0; i < 3; i++) {
        detector.checkBeforeAccess('glob', '/a', undefined, undefined, 'p');
        detector.checkBeforeAccess('glob', '/b', undefined, undefined, 'p');
      }

      const result = detector.checkBeforeAccess(
        'glob',
        '/a',
        undefined,
        undefined,
        'p'
      );
      expect(result.blocked).toBe(true);
    });

    test('交替访问不同目标各 2 次 ⇒ 不拦（乒乓 ≠ 循环）', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      for (let i = 0; i < 2; i++) {
        detector.checkBeforeAccess('file_read', '/a.txt');
        detector.checkBeforeAccess('file_read', '/b.txt');
      }

      const result = detector.checkBeforeAccess('file_read', '/a.txt');
      expect(result.warning).toBe(false);
      expect(result.blocked).toBe(false);
    });
  });

  describe('非 IO 工具', () => {
    test('非读写工具调用应重置计数器', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      detector.checkBeforeAccess('file_read', '/test.txt');
      detector.checkBeforeAccess('file_read', '/test.txt');
      // 非 IO 工具
      detector.checkBeforeAccess('web_search', '/test.txt');

      const result = detector.checkBeforeAccess('file_read', '/test.txt');
      expect(result.warning).toBe(false);
    });
  });

  describe('读写交替（2026-11-05 口径修正）', () => {
    test('读→改→读→改 同一文件不算循环（写有进展，不进入重复窗口）', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      for (let i = 0; i < 4; i++) {
        const read = detector.checkBeforeAccess('file_read', '/prd.md');
        expect(read.blocked).toBe(false);
        const edit = detector.checkBeforeAccess('file_edit', '/prd.md');
        expect(edit.blocked).toBe(false);
      }
    });

    test('写会移除该目标的历史读计数（先读 3 次再写，再读不累积到 4）', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      detector.checkBeforeAccess('file_read', '/doc.md');
      detector.checkBeforeAccess('file_read', '/doc.md');
      detector.checkBeforeAccess('file_read', '/doc.md');
      detector.checkBeforeAccess('file_edit', '/doc.md');

      const after = detector.checkBeforeAccess('file_read', '/doc.md');
      expect(after.blocked).toBe(false);
    });

    test('连续读同一文件仍然会被拦（回归）', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      detector.checkBeforeAccess('file_read', '/doc.md');
      detector.checkBeforeAccess('file_read', '/doc.md');
      detector.checkBeforeAccess('file_read', '/doc.md');
      expect(detector.checkBeforeAccess('file_read', '/doc.md').blocked).toBe(
        true
      );
    });
  });

  describe('reset', () => {
    test('reset 后所有计数归零', () => {
      const detector = new FileIOLoopDetector({
        warningThreshold: 3,
        blockThreshold: 4,
      });

      detector.checkBeforeAccess('file_read', '/test.txt');
      detector.checkBeforeAccess('file_read', '/test.txt');
      detector.reset();

      const result = detector.checkBeforeAccess('file_read', '/test.txt');
      expect(result.warning).toBe(false);
    });
  });
});
