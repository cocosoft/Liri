import { describe, it, expect } from 'bun:test';
import { ImplicitEngineHook } from '@modules/project/ImplicitEngineHook';

describe('ImplicitEngineHook — Plan 多行重复标签', () => {
  it('多行重复需求标签全部提取', () => {
    const matches = ImplicitEngineHook.analyze(
      '需求：支持微信支付\n需求：支持支付宝'
    );
    const requirements = matches.filter(
      (m) => m.intent === 'plan' && m.contextType === 'requirement'
    );
    expect(requirements.map((m) => m.content)).toEqual([
      '支持微信支付',
      '支持支付宝',
    ]);
  });

  it('多行重复目标标签全部提取', () => {
    const result =
      ImplicitEngineHook.process('目标：第一个目标\n目标：第二个目标');
    expect(result.contexts).toEqual([
      { type: 'goal', content: '第一个目标' },
      { type: 'goal', content: '第二个目标' },
    ]);
  });

  it('重叠规则与重复内容仍去重', () => {
    const matches =
      ImplicitEngineHook.analyze('项目目标：开发工具\n目标：开发工具');
    const goals = matches.filter(
      (m) => m.intent === 'plan' && m.contextType === 'goal'
    );
    expect(goals.map((m) => m.content)).toEqual(['开发工具']);
  });
});
