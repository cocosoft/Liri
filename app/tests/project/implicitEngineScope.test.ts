import { describe, it, expect } from 'bun:test';
import { ImplicitEngineHook } from '@modules/project/ImplicitEngineHook';

describe('ImplicitEngineHook — scope 范围句式提取', () => {
  it('只做句式提取 scope 并保留限定语义', () => {
    const scopes = ImplicitEngineHook.analyze('只做前端').filter(
      (m) => m.intent === 'plan' && m.contextType === 'scope'
    );
    expect(scopes).toHaveLength(1);
    expect(scopes[0].content).toBe('只做前端');
  });

  it('不包含句式提取 scope 并保留否定语义', () => {
    const scopes = ImplicitEngineHook.analyze('不包含后端').filter(
      (m) => m.intent === 'plan' && m.contextType === 'scope'
    );
    expect(scopes).toHaveLength(1);
    expect(scopes[0].content).toBe('不包含后端');
  });

  it('仅限句式保持原有提取结果', () => {
    const scopes = ImplicitEngineHook.analyze('仅限移动端').filter(
      (m) => m.intent === 'plan' && m.contextType === 'scope'
    );
    expect(scopes).toHaveLength(1);
    expect(scopes[0].content).toBe('移动端');
  });

  it('范围标签句式不回归', () => {
    const scopes = ImplicitEngineHook.analyze('范围：前端').filter(
      (m) => m.intent === 'plan' && m.contextType === 'scope'
    );
    expect(scopes).toHaveLength(1);
    expect(scopes[0].content).toBe('前端');
  });
});
