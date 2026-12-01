// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P1（2026-11-21）：`computer_use` 工具行为回归锁。
 *
 * 覆盖（对应 browser-use-and-computer-use-completion.md §5 验收）：
 *   ① 截图**只回文件路径 + 尺寸/字节数**，绝不回 base64（防撑爆上下文）；
 *   ② 文件真实落盘到会话隔离目录，stop hook 的清理函数可删净；
 *   ③ 功能开关关闭 ⇒ 明确拒绝（并给出开启方式），不静默成功；
 *   ④ 平台不支持（Noop 适配器）⇒ 明确失败，不假装成功；
 *   ⑤ 参数校验：缺参 / 未知动作走可读错误。
 */

import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';

import { ComputerUseTool } from '@openliri/tool-desktop';
import { WindowsComputerUseAdapter } from '@openliri/infra/utils/computerUse/WindowsAdapter';
import type { ComputerUseAdapter } from '@openliri/infra/utils/computerUse/types';
import {
  cleanupScreenshotFiles,
  resolveScreenshotDir,
} from '@openliri/infra/utils/computerUse/screenshotStore';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const SESSION = 'test-session-computer-use';
const ctx = { sessionId: SESSION } as unknown as ToolUseContext;

/** 最小假适配器：2×2 JPEG（真实字节，便于断言尺寸/落盘） */
function fakeAdapter(): ComputerUseAdapter {
  return {
    capabilities: {
      screenshot: true,
      mouseControl: true,
      keyboardControl: true,
      clipboardAccess: true,
      appManagement: true,
      platform: 'win32',
    },
    isSupported: () => true,
    takeScreenshot: async () => ({
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x00, 0x01]),
      format: 'jpeg',
      width: 2,
      height: 2,
    }),
    mouseAction: async () => {},
    getMousePosition: async () => ({ x: 1, y: 2 }),
    keyboardAction: async () => {},
    getClipboard: async () => 'clip',
    setClipboard: async () => {},
    getRunningApps: async () => [],
    getFrontmostApp: async () => null,
    getDisplayGeometry: async () => ({
      width: 1920,
      height: 1080,
      scaleFactor: 1,
    }),
    getAllDisplays: async () => [],
    launchApp: async () => true,
    destroy: async () => {},
  } as unknown as ComputerUseAdapter;
}

/** 平台不支持的适配器（Noop 语义） */
function unsupportedAdapter(): ComputerUseAdapter {
  return {
    ...fakeAdapter(),
    isSupported: () => false,
  } as unknown as ComputerUseAdapter;
}

describe('P1：computer_use 工具行为', () => {
  const prevGate = process.env.FEATURE_COMPUTER_USE;

  beforeEach(() => {
    process.env.FEATURE_COMPUTER_USE = 'true';
  });

  afterAll(() => {
    if (prevGate === undefined) delete process.env.FEATURE_COMPUTER_USE;
    else process.env.FEATURE_COMPUTER_USE = prevGate;
    cleanupScreenshotFiles(SESSION);
  });

  it('开关关闭 ⇒ 明确拒绝并给出开启方式', async () => {
    // 显式 false：环境变量优先于用户设置（用户把 features.computerUse 打开后，
    // 单纯 delete env 会回落到用户设置 ⇒ 用例不再等价于"关闭"）
    process.env.FEATURE_COMPUTER_USE = 'false';
    const tool = new ComputerUseTool(fakeAdapter);
    const res = await tool.execute({ action: 'getMousePos' }, ctx);
    expect(res.success).toBe(false);
    expect(String(res.error)).toContain('COMPUTER_USE');
    expect(String(res.error)).toContain('功能开关');
    // §11：功能开关拒绝属准入类
    expect(res.failureKind).toBe('permission_denied');
  });

  it('截图只回路径/尺寸，不含 base64，且文件真实落盘', async () => {
    const tool = new ComputerUseTool(fakeAdapter);
    const res = await tool.execute({ action: 'screenshot' }, ctx);

    expect(res.success).toBe(true);
    const data = res.data as Record<string, unknown>;
    expect(data.base64).toBeUndefined();
    expect(data.width).toBe(2);
    expect(data.height).toBe(2);
    expect(typeof data.path).toBe('string');
    expect(String(data.path)).toContain(resolveScreenshotDir(SESSION));
    expect(existsSync(String(data.path))).toBe(true);
    expect(String(res.output)).toContain('analyze=true');
  });

  it('清理函数删净本会话截图', async () => {
    const tool = new ComputerUseTool(fakeAdapter);
    await tool.execute({ action: 'screenshot' }, ctx);
    const removed = cleanupScreenshotFiles(SESSION);
    expect(removed).toBeGreaterThanOrEqual(1);
  });

  it('平台不支持 ⇒ 明确失败（Noop 不假装成功）', async () => {
    const tool = new ComputerUseTool(unsupportedAdapter);
    const res = await tool.execute({ action: 'screenshot' }, ctx);
    expect(res.success).toBe(false);
    expect(String(res.error)).toContain('only supported');
    // §11：平台/适配器不可用属环境类
    expect(res.failureKind).toBe('env_unavailable');
  });

  it('缺参 / 未知动作走可读错误', async () => {
    const tool = new ComputerUseTool(fakeAdapter);
    const missing = await tool.execute({ action: 'mouseMove' }, ctx);
    expect(missing.success).toBe(false);
    expect(String(missing.error)).toContain('x and y are required');
    expect(missing.failureKind).toBe('tool_error');

    // §11 真机样本：zoom 缺 deltaX/deltaY
    const zoom = await tool.execute({ action: 'zoom', x: 1, y: 2 }, ctx);
    expect(zoom.success).toBe(false);
    expect(String(zoom.error)).toContain('required for zoom');
    expect(zoom.failureKind).toBe('tool_error');

    const unknown = await tool.execute(
      { action: 'not-an-action' as never },
      ctx
    );
    expect(unknown.success).toBe(false);
    expect(String(unknown.error)).toContain('Unknown action');
    expect(unknown.failureKind).toBe('tool_error');

    // 无前台窗口 ⇒ 目标不存在（假适配器返回 null）
    const noWindow = await tool.execute({ action: 'getFrontmostWindow' }, ctx);
    expect(noWindow.success).toBe(false);
    expect(noWindow.failureKind).toBe('not_found');
  });

  it('鼠标移动成功路径（动作分派）', async () => {
    const tool = new ComputerUseTool(fakeAdapter);
    const res = await tool.execute({ action: 'mouseMove', x: 10, y: 20 }, ctx);
    expect(res.success).toBe(true);
    expect(String(res.output)).toContain('(10, 20)');
  });

  it('区域截图脚本的 Size 必须加括号（真机 zoom 失败根因）', async () => {
    const adapter = new WindowsComputerUseAdapter();
    const captured: string[] = [];
    (
      adapter as unknown as {
        runPowerShell(
          script: string,
          timeoutMs?: number
        ): Promise<{ stdout: string }>;
      }
    ).runPowerShell = async (script) => {
      captured.push(script);
      return {
        stdout: `10,10\n${Buffer.from([1, 2, 3]).toString('base64')}`,
      };
    };

    const res = await adapter.takeScreenshot({
      region: { x: 0, y: 0, width: 10, height: 10 },
    });

    expect(captured).toHaveLength(1);
    // PowerShell 5.1 不允许方法实参位置裸写命令 ⇒ 必须 `(New-Object …)`
    expect(captured[0]).toContain('(New-Object System.Drawing.Size(');
    expect(captured[0]).not.toMatch(/,\s*New-Object System\.Drawing\.Size/);
    expect(res.width).toBe(10);
    expect(res.height).toBe(10);
  });
});
