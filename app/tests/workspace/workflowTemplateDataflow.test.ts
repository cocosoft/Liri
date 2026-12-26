/**
 * 模板步骤参数 `$ref` 解析单测（2026-12-26，Phase 0 Task 0-2）
 */
import { describe, expect, it } from 'bun:test';
import {
  resolveStepOutputRef,
  resolveTemplateStepParams,
} from '../../src/workspace/workflowTemplateDataflow';

describe('resolveStepOutputRef', () => {
  const outputs = {
    search: { text: 'hello', items: [{ name: 'first' }] },
  };

  it('提取整段输出与点号路径（含数组下标）', () => {
    expect(resolveStepOutputRef('steps.search.output', outputs)).toEqual(
      outputs.search
    );
    expect(resolveStepOutputRef('steps.search.output.text', outputs)).toBe(
      'hello'
    );
    expect(
      resolveStepOutputRef('steps.search.output.items.0.name', outputs)
    ).toBe('first');
  });

  it('步骤未产出 / 路径不存在 / 格式非法 ⇒ 抛错', () => {
    expect(() => resolveStepOutputRef('steps.other.output', outputs)).toThrow(
      '步骤 other 尚未产出结果'
    );
    expect(() =>
      resolveStepOutputRef('steps.search.output.nope', outputs)
    ).toThrow('参数引用路径不存在');
    expect(() => resolveStepOutputRef('bad.ref', outputs)).toThrow(
      '参数引用格式非法'
    );
  });
});

describe('resolveTemplateStepParams', () => {
  const outputs = { a: { list: [1, 2, 3] } };

  it('递归解析对象与数组中的引用；普通值原样保留', () => {
    const resolved = resolveTemplateStepParams(
      {
        fixed: 'x',
        nested: { first: { $ref: 'steps.a.output.list.0' }, same: 1 },
        arr: [{ $ref: 'steps.a.output.list.2' }, 'literal'],
      },
      outputs
    );
    expect(resolved).toEqual({
      fixed: 'x',
      nested: { first: 1, same: 1 },
      arr: [3, 'literal'],
    });
  });

  it('$ref 对象混入其他键 ⇒ 抛错（不猜测）', () => {
    expect(() =>
      resolveTemplateStepParams(
        { bad: { $ref: 'steps.a.output', extra: 1 } },
        outputs
      )
    ).toThrow('必须且只能形如');
  });
});
