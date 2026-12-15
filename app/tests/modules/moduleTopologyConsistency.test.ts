/**
 * A0-5 C-1：模块定义 / 初始化顺序 / 懒加载策略三表一致性回归锁
 */
import { describe, expect, it } from 'bun:test';
import {
  MODULE_DEFINITIONS,
  MODULE_INITIALIZATION_ORDER,
} from '../../src/modules/ModuleDefinitions';
import {
  DynamicLoadMode,
  ModuleLoadPriority,
} from '@openliri/kernel/LazyModuleStrategy';

describe('A0-5 C-1 三表拓扑一致性', () => {
  it('所有 MODULE_DEFINITIONS 定义都在初始化顺序中，且无重复', () => {
    const definedIds = Object.keys(MODULE_DEFINITIONS);
    const orderedIds = [...MODULE_INITIALIZATION_ORDER];
    expect(orderedIds.length).toBe(definedIds.length);
    expect(new Set(orderedIds).size).toBe(orderedIds.length);
    expect(new Set(orderedIds)).toEqual(new Set(definedIds));
  });

  it('workflow 已登记为 DEFERRED 批次模块（不再是拓扑孤儿）', () => {
    expect(MODULE_INITIALIZATION_ORDER).toContain('workflow');
    const schedule = MODULE_DEFINITIONS['workflow']?.schedule;
    expect(schedule?.priority).toBe(ModuleLoadPriority.DEFERRED);
    expect(schedule?.loadMode ?? DynamicLoadMode.BATCH).toBe(
      DynamicLoadMode.BATCH
    );
  });
});
