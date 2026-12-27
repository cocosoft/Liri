import { describe, expect, it } from 'bun:test';

import { ToolDefinitionAdapter } from '../../src/tools/utils/ToolDefinitionAdapter';
import type { ToolParameter } from '@openliri/infra/utils/toolContract/ToolTypes';

function makeAdapter(parameters: ToolParameter[]): ToolDefinitionAdapter {
  return new ToolDefinitionAdapter(
    { name: 'validated_tool', description: 'validated', parameters },
    async () => ({ success: true }) as never
  );
}

describe('ToolDefinitionAdapter 参数约束校验', () => {
  it('必填参数缺失/类型错误与合法输入', () => {
    const adapter = makeAdapter([
      { name: 'path', type: 'string', description: '', required: true },
      { name: 'count', type: 'number', description: '' },
    ]);

    expect(adapter.validateInput({})).toEqual({
      result: false,
      message: 'Missing required parameter: path',
    });
    expect(adapter.validateInput({ path: null })).toEqual({
      result: false,
      message: 'Missing required parameter: path',
    });
    expect(adapter.validateInput({ path: 'ok' })).toEqual({ result: true });
    expect(adapter.validateInput({ path: 'ok', count: 'x' })).toEqual({
      result: false,
      message: 'Invalid type for parameter count: expected number',
    });
    expect(adapter.validateInput({ path: 'ok', count: Number.NaN })).toEqual({
      result: false,
      message: 'Invalid type for parameter count: expected number',
    });
    expect(adapter.validateInput({ path: 'ok', count: 2 })).toEqual({
      result: true,
    });
  });

  it('options 枚举校验与 getInfo 透传', () => {
    const adapter = makeAdapter([
      {
        name: 'mode',
        type: 'string',
        description: '',
        options: ['a', 'b'],
      },
      {
        name: 'count',
        type: 'number',
        description: '',
        validation: { min: 1, max: 5 },
      },
    ]);

    expect(adapter.validateInput({ mode: 'c' })).toEqual({
      result: false,
      message: 'Invalid value for parameter mode: expected one of a, b',
    });
    expect(adapter.validateInput({ mode: 'a', count: 3 })).toEqual({
      result: true,
    });

    const info = adapter.getInfo();
    expect(info.params[0]?.enum).toEqual(['a', 'b']);
    expect(info.params[1]?.minimum).toBe(1);
    expect(info.params[1]?.maximum).toBe(5);
  });

  it('数值区间、长度、正则与自定义 validator 校验', () => {
    const adapter = makeAdapter([
      {
        name: 'count',
        type: 'number',
        description: '',
        validation: { min: 1, max: 5 },
      },
      {
        name: 'text',
        type: 'string',
        description: '',
        validation: { minLength: 2, maxLength: 4 },
      },
      {
        name: 'code',
        type: 'string',
        description: '',
        validation: { pattern: '^[A-Z]+$' },
      },
      {
        name: 'flag',
        type: 'string',
        description: '',
        validation: { validator: (value) => value === 'ok' },
      },
    ]);

    expect(adapter.validateInput({ count: 0 })).toEqual({
      result: false,
      message: 'Parameter count must be >= 1',
    });
    expect(adapter.validateInput({ count: 6 })).toEqual({
      result: false,
      message: 'Parameter count must be <= 5',
    });
    expect(adapter.validateInput({ text: 'a' })).toEqual({
      result: false,
      message: 'Parameter text must be at least 2 characters',
    });
    expect(adapter.validateInput({ text: 'abcde' })).toEqual({
      result: false,
      message: 'Parameter text must be at most 4 characters',
    });
    expect(adapter.validateInput({ code: 'abc' })).toEqual({
      result: false,
      message: 'Parameter code does not match pattern ^[A-Z]+$',
    });
    expect(adapter.validateInput({ flag: 'no' })).toEqual({
      result: false,
      message: 'Invalid value for parameter flag',
    });
    expect(
      adapter.validateInput({
        count: 3,
        text: 'abc',
        code: 'ABC',
        flag: 'ok',
      })
    ).toEqual({ result: true });
  });

  it('validator 抛错收敛为校验失败，可选参数缺省通过', () => {
    const adapter = makeAdapter([
      {
        name: 'x',
        type: 'string',
        description: '',
        validation: {
          validator: () => {
            throw new Error('validator boom');
          },
        },
      },
      { name: 'optional', type: 'string', description: '' },
    ]);

    expect(adapter.validateInput({ x: 'value' })).toEqual({
      result: false,
      message: 'Invalid value for parameter x',
    });
    expect(adapter.validateInput({})).toEqual({ result: true });
    expect(adapter.validateInput({ optional: undefined })).toEqual({
      result: true,
    });
  });

  it('getInfo 透传 minLength/maxLength', () => {
    const adapter = makeAdapter([
      {
        name: 'text',
        type: 'string',
        description: '',
        validation: { minLength: 2, maxLength: 4 },
      },
    ]);

    const param = adapter.getInfo().params[0];
    expect(param?.minLength).toBe(2);
    expect(param?.maxLength).toBe(4);
  });
});
