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
});
