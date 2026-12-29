/**
 * #1910：ToolDefinitionAdapter / ToolLazyWrapper getInfo() 防御性拷贝。
 */
import { describe, expect, it } from 'bun:test';
import { ToolDefinitionAdapter } from '@openliri/tool/utils/ToolDefinitionAdapter';
import { ToolLazyWrapper } from '@modules/tools/utils/ToolLazyWrapper';
import type { ToolInfo } from '@modules/tools/types/Tool';

describe('#1910 getInfo 引用隔离', () => {
  it('修改 adapter getInfo 返回对象不影响内部元数据', () => {
    const adapter = new ToolDefinitionAdapter(
      {
        name: 'def_tool',
        description: 'original',
        parameters: [{ name: 'p', type: 'string', description: 'p' }],
      },
      async () => ({ success: true }) as never
    );
    const info = adapter.getInfo();
    info.name = 'hacked';
    info.description = 'changed';
    info.params[0].name = 'changed';
    (info.params[0].enum as string[] | undefined)?.push?.('x');
    expect(adapter.getInfo().name).toBe('def_tool');
    expect(adapter.getInfo().description).toBe('original');
    expect(adapter.getInfo().params[0].name).toBe('p');
  });

  it('修改未加载 wrapper getInfo 返回值不影响内部 metadata', () => {
    const metadata: ToolInfo = {
      name: 'lazy_tool',
      description: 'original',
      params: [
        {
          name: 'p',
          type: 'string',
          description: 'p',
          required: false,
        },
      ],
      enabled: true,
      readOnly: true,
      destructive: false,
      concurrencySafe: false,
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
      aliases: ['lazy'],
      tags: [],
      searchTips: ['tip'],
    };
    const loader = {
      isLoaded: () => false,
      getSync: () => {
        throw new Error('not loaded');
      },
      get: async () => ({}),
    };
    const wrapper = new ToolLazyWrapper(metadata as never, loader as never);
    const info = wrapper.getInfo();
    info.name = 'hacked';
    info.params[0].name = 'changed';
    info.aliases?.push('bad');
    info.searchTips?.push('bad');
    expect(wrapper.getInfo().name).toBe('lazy_tool');
    expect(wrapper.getInfo().params[0].name).toBe('p');
    expect(wrapper.getInfo().aliases).toEqual(['lazy']);
    expect(wrapper.getInfo().searchTips).toEqual(['tip']);
  });
});
