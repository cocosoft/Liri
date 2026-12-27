/**
 * Issue #1118：媒体模块 17 个运行期工具 getInfo() 元数据必须与运行期声明一致。
 * 覆盖 aliases / concurrencySafe / readOnly / destructive / enabled / name。
 */
import { describe, it, expect } from 'bun:test';
import { createMediaModuleTools } from '@openliri/tool-media';

const tools = createMediaModuleTools();

describe('媒体工具 getInfo 元数据与运行期声明一致（Issue #1118）', () => {
  for (const tool of tools) {
    it(`${tool.name}`, () => {
      const info = tool.getInfo();

      expect(info.name).toBe(tool.name);
      expect(info.aliases ?? []).toEqual(tool.aliases ?? []);
      expect(info.concurrencySafe).toBe(tool.isConcurrencySafe());
      expect(info.readOnly).toBe(tool.isReadOnly());
      expect(info.destructive).toBe(tool.isDestructive?.() ?? false);
      expect(info.enabled).toBe(tool.isEnabled());
    });
  }
});
