/**
 * A6-1-0 模块能力分类声明测试
 *
 * 锁定：`ModuleDefinition.pluginCapability` 为可选字段；已声明的值必须通过
 * SDK `validateCategory()` 校验，且与预期模块映射一致（office 复合：doc/mail/calendar）。
 */
import { describe, expect, it } from 'bun:test';
import { getCategoryMeta, validateCategory } from '@modules/plugin-sdk';
import { MODULE_DEFINITIONS } from '../../src/modules/ModuleDefinitions';
import { ModuleEnablement } from '../../src/modules/moduleEnablement';

describe('A6-1-0 模块 pluginCapability 声明', () => {
  it('已确认类别模块声明与 SDK 分类一致', () => {
    const expected: Record<string, string> = {
      doc: 'office',
      mail: 'office',
      calendar: 'office',
      media: 'image_generation',
      skills: 'skill',
      voice: 'speech',
    };
    for (const [id, capability] of Object.entries(expected)) {
      expect(MODULE_DEFINITIONS[id]?.pluginCapability).toBe(capability);
    }
  });

  it('所有已声明的 pluginCapability 均通过 SDK validateCategory 校验', () => {
    const declared = Object.values(MODULE_DEFINITIONS).filter(
      (definition) => definition.pluginCapability !== undefined
    );
    expect(declared.length).toBeGreaterThanOrEqual(6);
    for (const definition of declared) {
      expect(validateCategory(definition.pluginCapability!)).toBe(true);
    }
    expect(getCategoryMeta('office').composite).toBe(true);
  });

  it('未声明能力的模块保持 undefined（字段可选，不影响调度与启停）', () => {
    expect(MODULE_DEFINITIONS['core']?.pluginCapability).toBeUndefined();
    const enablement = ModuleEnablement.resolve(
      { disabled: ['media'] },
      Object.keys(MODULE_DEFINITIONS)
    );
    expect(enablement.isEnabled('media')).toBe(false);
    expect(enablement.isEnabled('core')).toBe(true);
  });

  it('A6-2d：A6-2 涉及的无 SDK 类别模块不伪造 pluginCapability', () => {
    for (const id of ['auto-reply', 'docs', 'knowledge', 'buddy'] as const) {
      expect(MODULE_DEFINITIONS[id]).toBeDefined();
      expect(MODULE_DEFINITIONS[id]?.pluginCapability).toBeUndefined();
    }
  });
});
