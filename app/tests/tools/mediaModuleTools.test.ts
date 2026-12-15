/**
 * A6-1-1 media 试点：工具清单归位到 @openliri/tool-media 后与治理表一一对应
 */
import { describe, expect, it } from 'bun:test';
import { createMediaModuleTools } from '@openliri/tool-media';
import { MEDIA_TOOL_GOVERNANCE } from '../../src/tools/moduleToolGovernance';
import { MODULE_DEFINITIONS } from '../../src/modules/ModuleDefinitions';

describe('A6-1-1 media 模块工具清单归位', () => {
  it('包内 createMediaModuleTools() 返回 16 个工具，名称唯一且与治理表一致', () => {
    const tools = createMediaModuleTools();
    expect(tools.length).toBe(16);
    const names = tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(16);
    expect([...names].sort()).toEqual(
      MEDIA_TOOL_GOVERNANCE.map((gov) => gov.name).sort()
    );
    for (const tool of tools) {
      expect(typeof tool.execute).toBe('function');
    }
  });

  it('media 模块定义声明 image_generation 能力（A6-1-0 衔接）', () => {
    expect(MODULE_DEFINITIONS['media']?.pluginCapability).toBe(
      'image_generation'
    );
  });
});
