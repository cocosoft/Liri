/**
 * A1 模块启停解析器（ModuleEnablement）单测
 *
 * 覆盖规则：默认全启、disabled 单模块、enabled 白名单、两侧冲突、未知 id、
 * 不可禁用集、硬依赖冲突（fail-fast）、可选依赖被禁静默、配置类型非法。
 */
import { describe, expect, it } from 'bun:test';
import { ModuleEnablement } from '../../src/modules/moduleEnablement';

const MINIMAL_WHITELIST = [
  'core',
  'infrastructure',
  'modules',
  'security',
  'error',
  'permission',
  'sandbox',
  'featureflags',
];

function expectErrorCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  expect((caught as { code?: string }).code).toBe(code);
}

describe('ModuleEnablement.resolve', () => {
  it('未配置（undefined）⇒ 默认全部启用', () => {
    const enablement = ModuleEnablement.resolve(undefined);
    expect(enablement.getDisabledModuleIds()).toEqual([]);
    expect(enablement.isEnabled('core')).toBe(true);
    expect(enablement.isEnabled('docs')).toBe(true);
  });

  it('disabled 单模块：仅该模块被禁用；可选依赖被禁静默跳过', () => {
    const enablement = ModuleEnablement.resolve({ disabled: ['docs'] });
    expect(enablement.isEnabled('docs')).toBe(false);
    expect(enablement.isEnabled('knowledge')).toBe(true); // knowledge 仅可选依赖 docs
    expect(enablement.getDisabledModuleIds()).toEqual(['docs']);
  });

  it('enabled 白名单：仅列出的模块启用（空 enabled 视为未配置）', () => {
    const enablement = ModuleEnablement.resolve({
      enabled: [...MINIMAL_WHITELIST, 'docs'],
    });
    expect(enablement.isEnabled('docs')).toBe(true);
    expect(enablement.isEnabled('security')).toBe(true);
    expect(enablement.isEnabled('mail')).toBe(false);
    expect(enablement.getDisabledModuleIds()).not.toContain('docs');
    expect(enablement.getDisabledModuleIds()).toContain('mail');

    const emptyEnabled = ModuleEnablement.resolve({ enabled: [] });
    expect(emptyEnabled.isEnabled('mail')).toBe(true);
    expect(emptyEnabled.getDisabledModuleIds()).toEqual([]);
  });

  it('同一 id 同时出现在 enabled 与 disabled ⇒ fail-fast', () => {
    expectErrorCode(
      () => ModuleEnablement.resolve({ enabled: ['docs'], disabled: ['docs'] }),
      'MODULE_ENABLEMENT_CONFLICT'
    );
  });

  it('未知模块 id ⇒ fail-fast', () => {
    expectErrorCode(
      () => ModuleEnablement.resolve({ disabled: ['no-such-module'] }),
      'MODULE_ENABLEMENT_UNKNOWN_ID'
    );
  });

  it('不可禁用集被禁用（显式 disabled 或白名单遗漏）⇒ fail-fast', () => {
    expectErrorCode(
      () => ModuleEnablement.resolve({ disabled: ['security'] }),
      'MODULE_ENABLEMENT_FORBIDDEN_DISABLE'
    );
    expectErrorCode(
      () =>
        ModuleEnablement.resolve({
          enabled: MINIMAL_WHITELIST.filter((id) => id !== 'security'),
        }),
      'MODULE_ENABLEMENT_FORBIDDEN_DISABLE'
    );
  });

  it('硬依赖被禁用而本模块启用 ⇒ fail-fast', () => {
    // doc 硬依赖 tools；tools 不在不可禁用集内
    expectErrorCode(
      () => ModuleEnablement.resolve({ disabled: ['tools'] }),
      'MODULE_ENABLEMENT_DEPENDENCY_CONFLICT'
    );
  });

  it('配置类型非法（enabled/disabled 非字符串数组）⇒ fail-fast', () => {
    expectErrorCode(
      () =>
        ModuleEnablement.resolve({ enabled: 'docs' as unknown as string[] }),
      'MODULE_ENABLEMENT_INVALID_CONFIG'
    );
    expectErrorCode(
      () =>
        ModuleEnablement.resolve({
          disabled: [123] as unknown as string[],
        }),
      'MODULE_ENABLEMENT_INVALID_CONFIG'
    );
  });
});
