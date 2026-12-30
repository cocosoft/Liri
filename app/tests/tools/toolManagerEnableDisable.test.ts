/**
 * ToolManager enableTool/disableTool 懒加载与未知工具语义回归（issue #2506）。
 */
import { describe, expect, it } from 'bun:test';
import { ToolManager } from '../../src/tools/ToolManager';

describe('ToolManager enable/disable（issue #2506）', () => {
  it('disableTool 先确保懒加载；enableTool 对未知工具抛错且不发事件', () => {
    const manager = new ToolManager();
    const enabledEvents: string[] = [];
    manager.on('enabled', (payload: { toolName?: string }) => {
      if (payload?.toolName) enabledEvents.push(payload.toolName);
    });

    try {
      expect(() => manager.disableTool('bash')).not.toThrow();
      expect(() => manager.enableTool('bash')).not.toThrow();
      expect(() => manager.enableTool('definitely-not-a-tool')).toThrow(
        /工具未找到/
      );
      expect(enabledEvents).not.toContain('definitely-not-a-tool');
    } finally {
      manager.enableTool('bash');
    }
  });
});
