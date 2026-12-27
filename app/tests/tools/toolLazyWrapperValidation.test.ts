import { describe, expect, it } from 'bun:test';

import { ToolLazyWrapper } from '../../src/tools/utils/ToolLazyWrapper';

const metadata = {
  name: 'lazy_validation_tool',
  description: '',
  params: [],
} as never;

function makeWrapper(loader: Record<string, unknown>): ToolLazyWrapper {
  return new ToolLazyWrapper(metadata, loader as never);
}

describe('ToolLazyWrapper 输入校验委托', () => {
  it('未加载时 validateInput 同步加载并委托真实校验', () => {
    let loadSyncCalls = 0;
    const realTool = {
      name: 'lazy_validation_tool',
      validateInput: () => ({ result: false, message: 'bad input' }),
    };
    const wrapper = makeWrapper({
      isLoaded: () => false,
      getSync: () => realTool,
      loadSync: () => {
        loadSyncCalls += 1;
        return realTool;
      },
      get: async () => realTool,
    });

    expect(wrapper.validateInput?.({})).toEqual({
      result: false,
      message: 'bad input',
    });
    expect(loadSyncCalls).toBe(1);
  });

  it('validateInputWithContext 在真实工具仅有 validateInput 时回退委托', async () => {
    const realTool = {
      name: 'lazy_validation_tool',
      validateInput: () => ({ result: false, message: 'bad input' }),
    };
    const wrapper = makeWrapper({
      isLoaded: () => true,
      getSync: () => realTool,
      loadSync: () => realTool,
      get: async () => realTool,
    });

    await expect(
      wrapper.validateInputWithContext?.({}, {} as never)
    ).resolves.toEqual({ result: false, message: 'bad input' });
  });

  it('validateInputWithContext 优先委托真实 validateInputWithContext', async () => {
    let contextValidated = false;
    const realTool = {
      name: 'lazy_validation_tool',
      validateInput: () => ({ result: true }),
      validateInputWithContext: async () => {
        contextValidated = true;
        return { result: false, message: 'context invalid' };
      },
    };
    const wrapper = makeWrapper({
      isLoaded: () => true,
      getSync: () => realTool,
      loadSync: () => realTool,
      get: async () => realTool,
    });

    await expect(
      wrapper.validateInputWithContext?.({}, {} as never)
    ).resolves.toEqual({ result: false, message: 'context invalid' });
    expect(contextValidated).toBe(true);
  });

  it('真实工具通过或无校验/无法加载时返回通过', async () => {
    const passingTool = {
      name: 'lazy_validation_tool',
      validateInput: () => ({ result: true }),
    };
    const passing = makeWrapper({
      isLoaded: () => true,
      getSync: () => passingTool,
      loadSync: () => passingTool,
      get: async () => passingTool,
    });
    expect(passing.validateInput?.({})).toEqual({ result: true });

    const noValidationTool = { name: 'lazy_validation_tool' };
    const noValidation = makeWrapper({
      isLoaded: () => true,
      getSync: () => noValidationTool,
      loadSync: () => noValidationTool,
      get: async () => noValidationTool,
    });
    expect(noValidation.validateInput?.({})).toEqual({ result: true });

    const failingLoader = {
      isLoaded: () => false,
      getSync: () => {
        throw new Error('not loaded');
      },
      loadSync: () => {
        throw new Error('cannot load sync');
      },
      get: async () => {
        throw new Error('cannot load');
      },
    };
    const fallback = makeWrapper(failingLoader);
    expect(fallback.validateInput?.({})).toEqual({ result: true });
  });
});
