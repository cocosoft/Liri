/**
 * #1841：`diagnose integrity` 的 Windows 完整性状态查看与用户确认修复入口。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { DiagnoseHandler } from '../../src/cli/handlers/diagnoseHandler';

const lowReport = {
  ok: false,
  low: [{ path: 'E:\\repo', source: 'E:\\repo' }],
  unreadable: [],
};

describe('DiagnoseHandler integrity（#1841）', () => {
  it('仅查看：输出 Low 路径与修复提示，不调用 repairIntegrity', async () => {
    const logs: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation(
      (...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      }
    );
    let healed = false;
    try {
      const handler = new DiagnoseHandler({
        platform: 'win32',
        inspectIntegrity: async () => lowReport,
        repairIntegrity: async () => {
          healed = true;
          return {
            repaired: [],
            skipped: [],
            failures: [],
            posture: { ok: true, low: [], unreadable: [] },
          };
        },
      });
      const handled = await handler.handle('integrity', []);
      expect(handled).toBe(true);
      expect(healed).toBe(false);
      const output = logs.join('\n');
      expect(output).toContain('E:\\repo');
      expect(output).toContain('--fix');
    } finally {
      spy.mockRestore();
    }
  });

  it('--fix --project-root：用户显式确认后修复项目根并输出结果', async () => {
    const logs: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation(
      (...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      }
    );
    let received: { includeProjectRoot?: boolean } | undefined;
    try {
      const handler = new DiagnoseHandler({
        platform: 'win32',
        inspectIntegrity: async () => lowReport,
        repairIntegrity: async (options) => {
          received = options;
          return {
            repaired: ['E:\\repo'],
            skipped: [],
            failures: [],
            posture: { ok: true, low: [], unreadable: [] },
          };
        },
      });
      const handled = await handler.handle('integrity', [
        '--fix',
        '--project-root',
      ]);
      expect(handled).toBe(true);
      expect(received).toEqual({ includeProjectRoot: true });
      const output = logs.join('\n');
      expect(output).toContain('E:\\repo');
      expect(output).toContain('已修复');
    } finally {
      spy.mockRestore();
    }
  });

  it('--fix --cwd：显式透传会话 worktree 作用域进行巡检与修复', async () => {
    const logs: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation(
      (...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      }
    );
    let inspectedCwd: string | undefined;
    let received: { includeProjectRoot?: boolean; cwd?: string } | undefined;
    try {
      const handler = new DiagnoseHandler({
        platform: 'win32',
        inspectIntegrity: async (options) => {
          inspectedCwd = options?.cwd;
          return lowReport;
        },
        repairIntegrity: async (options) => {
          received = options;
          return {
            repaired: ['E:\\repo\\app\\package.json'],
            skipped: [],
            failures: [],
            posture: { ok: true, low: [], unreadable: [] },
          };
        },
      });
      const handled = await handler.handle('integrity', [
        '--fix',
        '--cwd',
        'E:\\repo\\wt',
      ]);
      expect(handled).toBe(true);
      expect(received).toEqual({
        includeProjectRoot: false,
        cwd: 'E:\\repo\\wt',
      });
      expect(inspectedCwd).toBe('E:\\repo\\wt');
      expect(logs.join('\n')).toContain('已修复');
    } finally {
      spy.mockRestore();
    }
  });

  it('非 Windows：明确返回不支持', async () => {
    const logs: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation(
      (...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      }
    );
    try {
      const handler = new DiagnoseHandler({ platform: 'linux' });
      const handled = await handler.handle('integrity', []);
      expect(handled).toBe(true);
      expect(logs.join('\n')).toContain('仅支持 Windows');
    } finally {
      spy.mockRestore();
    }
  });
});
