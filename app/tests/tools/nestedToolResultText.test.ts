// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `unwrapNestedToolResultText`（2026-12-05）：历史重放产生的嵌套 tool_result 解包。
 */
import { describe, expect, it } from 'bun:test';
import { unwrapNestedToolResultText } from '@openliri/infra/utils/toolContract';

const wrapValue = (value: string) =>
  JSON.stringify([{ type: 'tool_result', value, toolCallId: 'c1' }]);
const wrapContent = (content: string) =>
  JSON.stringify([{ type: 'tool_result', content, tool_use_id: 'c1' }]);

describe('unwrapNestedToolResultText', () => {
  it('普通字符串原样返回', () => {
    expect(unwrapNestedToolResultText('ok')).toBe('ok');
    expect(unwrapNestedToolResultText('[not-json]')).toBe('[not-json]');
  });

  it('单层 / 多层 value 包裹递归还原', () => {
    expect(unwrapNestedToolResultText(wrapValue('失败正文'))).toBe('失败正文');
    expect(unwrapNestedToolResultText(wrapValue(wrapValue('失败正文')))).toBe(
      '失败正文'
    );
  });

  it('兼容 unified 形状的 content 字段', () => {
    expect(unwrapNestedToolResultText(wrapContent('unified'))).toBe('unified');
  });

  it('单个 tool_result 对象（非数组）同样解包', () => {
    expect(
      unwrapNestedToolResultText(
        JSON.stringify({ type: 'tool_result', value: 'single' })
      )
    ).toBe('single');
  });
});
