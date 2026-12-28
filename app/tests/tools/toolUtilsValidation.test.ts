import { describe, expect, it } from 'bun:test';

import { ToolUtils } from '@openliri/tool-base/utils/ToolUtils';
import type { ToolParam } from '@openliri/infra/utils/toolContract/Tool';

function makeParam(overrides: Record<string, unknown> = {}): ToolParam {
  return {
    name: 'x',
    type: 'string',
    description: '',
    required: false,
    ...overrides,
  } as unknown as ToolParam;
}

function makeTool(param: ToolParam): never {
  return { params: [param] } as never;
}

describe('ToolUtils 参数校验口径统一', () => {
  it('必填 any 参数收到 undefined/null 判为缺失而非放行', () => {
    const tool = makeTool(makeParam({ type: 'any', required: true }));

    expect(ToolUtils.validateInput(tool, { x: undefined })).toEqual({
      valid: false,
      error: 'Missing required parameter: x',
    });
    expect(ToolUtils.validateInput(tool, { x: null })).toEqual({
      valid: false,
      error: 'Missing required parameter: x',
    });
  });

  it('必填 string 参数 null/缺键判缺失，合法值通过，错误类型报类型错误', () => {
    const tool = makeTool(makeParam({ type: 'string', required: true }));

    expect(ToolUtils.validateInput(tool, { x: null })).toEqual({
      valid: false,
      error: 'Missing required parameter: x',
    });
    expect(ToolUtils.validateInput(tool, {})).toEqual({
      valid: false,
      error: 'Missing required parameter: x',
    });
    expect(ToolUtils.validateInput(tool, { x: 'ok' })).toEqual({
      valid: true,
      error: null,
    });
    expect(ToolUtils.validateInput(tool, { x: 123 })).toEqual({
      valid: false,
      error: 'Invalid type for parameter x: expected string',
    });
  });

  it('可选 string 参数显式 undefined 视为未传', () => {
    const tool = makeTool(makeParam({ type: 'string', required: false }));

    expect(ToolUtils.validateInput(tool, { x: undefined })).toEqual({
      valid: true,
      error: null,
    });
  });

  it('validateParamValue 必填 null 判缺失，合法/错误类型保持一致', () => {
    const anyRequired = makeParam({ type: 'any', required: true });
    expect(ToolUtils.validateParamValue(anyRequired, null)).toEqual({
      valid: false,
      error: 'Missing required parameter: x',
    });

    const stringRequired = makeParam({ type: 'string', required: true });
    expect(ToolUtils.validateParamValue(stringRequired, 'ok')).toEqual({
      valid: true,
      error: null,
    });
    expect(ToolUtils.validateParamValue(stringRequired, 123)).toEqual({
      valid: false,
      error: 'Invalid type for parameter x: expected string',
    });
  });

  it('integer 类型与 number 边界校验', () => {
    const count = makeParam({
      name: 'count',
      type: 'integer',
      minimum: 1,
      maximum: 3,
    });
    expect(ToolUtils.validateParamValue(count, 2)).toEqual({
      valid: true,
      error: null,
    });
    expect(ToolUtils.validateParamValue(count, 2.5)).toEqual({
      valid: false,
      error: 'Invalid type for parameter count: expected integer',
    });
    expect(ToolUtils.validateParamValue(count, 0)).toEqual({
      valid: false,
      error: 'Parameter count must be >= 1',
    });
    expect(ToolUtils.validateParamValue(count, 4)).toEqual({
      valid: false,
      error: 'Parameter count must be <= 3',
    });
  });

  it('enum 与字符串长度约束校验', () => {
    const mode = makeParam({
      name: 'mode',
      type: 'string',
      enum: ['a', 'b'],
    });
    expect(ToolUtils.validateParamValue(mode, 'a')).toEqual({
      valid: true,
      error: null,
    });
    expect(ToolUtils.validateParamValue(mode, 'c')).toEqual({
      valid: false,
      error: 'Invalid value for parameter mode: expected one of a, b',
    });

    const text = makeParam({
      name: 'text',
      type: 'string',
      minLength: 2,
      maxLength: 4,
    });
    expect(ToolUtils.validateParamValue(text, 'a')).toEqual({
      valid: false,
      error: 'Parameter text must have length >= 2',
    });
    expect(ToolUtils.validateParamValue(text, 'abcde')).toEqual({
      valid: false,
      error: 'Parameter text must have length <= 4',
    });
  });

  it('对象 properties 嵌套校验与 additionalProperties=false 拒绝未知键', () => {
    const config = makeParam({
      name: 'config',
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: makeParam({
          name: 'mode',
          type: 'string',
          enum: ['a', 'b'],
          required: true,
        }),
        nested: makeParam({
          name: 'nested',
          type: 'object',
          additionalProperties: false,
          properties: {
            count: makeParam({
              name: 'count',
              type: 'integer',
              minimum: 1,
            }),
          },
        }),
      },
    });
    expect(
      ToolUtils.validateParamValue(config, {
        mode: 'a',
        nested: { count: 2 },
      })
    ).toEqual({ valid: true, error: null });
    expect(ToolUtils.validateParamValue(config, {})).toEqual({
      valid: false,
      error: 'Missing required parameter: config.mode',
    });
    expect(ToolUtils.validateParamValue(config, { mode: 'c' })).toEqual({
      valid: false,
      error: 'Invalid value for parameter config.mode: expected one of a, b',
    });
    expect(
      ToolUtils.validateParamValue(config, { mode: 'a', extra: 1 })
    ).toEqual({
      valid: false,
      error: 'Unknown property for parameter config: extra',
    });
    expect(
      ToolUtils.validateParamValue(config, { mode: 'a', nested: { count: 0 } })
    ).toEqual({
      valid: false,
      error: 'Parameter config.nested.count must be >= 1',
    });
    expect(
      ToolUtils.validateParamValue(config, {
        mode: 'a',
        nested: { count: 1, x: 2 },
      })
    ).toEqual({
      valid: false,
      error: 'Unknown property for parameter config.nested: x',
    });
  });

  it('数组 items 基础类型与对象字段校验', () => {
    const ids = makeParam({
      name: 'ids',
      type: 'array',
      items: { type: 'integer', minimum: 0 },
    });
    expect(ToolUtils.validateParamValue(ids, [1, 2])).toEqual({
      valid: true,
      error: null,
    });
    expect(ToolUtils.validateParamValue(ids, [1, -1])).toEqual({
      valid: false,
      error: 'Parameter ids[1] must be >= 0',
    });
    expect(ToolUtils.validateParamValue(ids, [1, 'x'])).toEqual({
      valid: false,
      error: 'Invalid type for parameter ids[1]: expected integer',
    });

    const options = makeParam({
      name: 'options',
      type: 'array',
      minLength: 1,
      maxLength: 2,
      items: {
        type: 'object',
        required: ['label'],
        properties: {
          label: makeParam({
            name: 'label',
            type: 'string',
            minLength: 1,
          }),
          enabled: makeParam({ name: 'enabled', type: 'boolean' }),
        },
      },
    });
    expect(
      ToolUtils.validateParamValue(options, [{ label: 'ok', enabled: true }])
    ).toEqual({ valid: true, error: null });
    expect(ToolUtils.validateParamValue(options, [])).toEqual({
      valid: false,
      error: 'Parameter options must have length >= 1',
    });
    expect(
      ToolUtils.validateParamValue(options, [
        { label: 'a' },
        { label: 'b' },
        { label: 'c' },
      ])
    ).toEqual({
      valid: false,
      error: 'Parameter options must have length <= 2',
    });
    expect(ToolUtils.validateParamValue(options, [{}])).toEqual({
      valid: false,
      error: 'Missing required parameter: options[0].label',
    });
    expect(
      ToolUtils.validateParamValue(options, [{ label: 'ok', enabled: 'yes' }])
    ).toEqual({
      valid: false,
      error: 'Invalid type for parameter options[0].enabled: expected boolean',
    });
  });
});
