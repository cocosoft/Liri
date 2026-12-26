/**
 * 内核瘦身 P1b（方案 A）—— 模块分级守卫
 *
 * 钉三件事：
 *  ① 15 个"纯记账"模块确实为 `ON_DEMAND`，且**不在**批次名单里；
 *  ② `cli` **仍然**是 BATCH —— 它是 CRITICAL 模块 `commands` 的必需依赖，
 *     `ModuleRegistry.initialize()` 会递归初始化它 ⇒ 标成 ON_DEMAND 也无效果（有意的例外）；
 *  ③ **真正的回归保护**：名单内每个模块在 `MODULE_DEFINITIONS` 里**必须没有 `initialize()`**
 *     —— 谁给它加了初始化动作，本测试即红：说明它不再是"纯记账"，必须重新分级（并更新 P1a 报告）。
 */
import { describe, expect, it } from 'bun:test';

import {
  DynamicLoadMode,
  ModuleLoadPriority,
} from '@openliri/kernel/LazyModuleStrategy';
import {
  MODULE_DEFINITIONS,
  MODULE_INITIALIZATION_ORDER,
} from '../../src/modules/ModuleDefinitions';

/**
 * P1b（2026-10-20）「纯记账」ON_DEMAND 名单（15 项；`flows` 于 2026-12-26 退役移除）
 *
 * 原常量在 kernel `PURE_ACCOUNTING_ON_DEMAND_MODULES`；A4-4-3 删除旧策略表后，
 * 该名单随回归守卫保留在测试本地（理由：这些模块无 initialize、无启动面静态引用）。
 */
const PURE_ACCOUNTING_ON_DEMAND_MODULES: readonly string[] = [
  'acp',
  'terminal',
  'daemon',
  'credentials',
  'enterprise',
  'vim',
  'buddy',
  'remote',
  'keybindings',
  'delivery',
  'auto-reply',
  'extensions',
  'insights',
  'mail',
  'calendar',
];

/** A4-4：从定义层 schedule 计算生效加载模式（缺省 BATCH） */
function loadModeOf(id: string): DynamicLoadMode {
  return MODULE_DEFINITIONS[id]?.schedule?.loadMode ?? DynamicLoadMode.BATCH;
}

function deferredIdsFromDefinitions(): string[] {
  return MODULE_INITIALIZATION_ORDER.filter((id) => {
    const schedule = MODULE_DEFINITIONS[id]?.schedule;
    return (
      schedule?.priority === ModuleLoadPriority.DEFERRED &&
      (schedule?.loadMode ?? DynamicLoadMode.BATCH) !==
        DynamicLoadMode.ON_DEMAND
    );
  });
}

function onDemandIdsFromDefinitions(): string[] {
  return MODULE_INITIALIZATION_ORDER.filter(
    (id) =>
      MODULE_DEFINITIONS[id]?.schedule?.priority ===
        ModuleLoadPriority.DEFERRED &&
      loadModeOf(id) === DynamicLoadMode.ON_DEMAND
  );
}

describe('P1b 方案 A：纯记账模块降级为 ON_DEMAND', () => {
  it('名单内 15 个模块的生效加载模式都是 ON_DEMAND', () => {
    expect(PURE_ACCOUNTING_ON_DEMAND_MODULES.length).toBe(15);
    for (const id of PURE_ACCOUNTING_ON_DEMAND_MODULES) {
      expect({ id, mode: loadModeOf(id) }).toEqual({
        id,
        mode: DynamicLoadMode.ON_DEMAND,
      });
    }
  });

  it('名单内模块不再出现在批次（BATCH）名单里', () => {
    const batch = new Set(deferredIdsFromDefinitions());
    for (const id of PURE_ACCOUNTING_ON_DEMAND_MODULES) {
      expect({ id, inBatch: batch.has(id) }).toEqual({ id, inBatch: false });
    }
  });

  it('cli 仍为 BATCH（commands 的必需依赖，降级无效果）', () => {
    expect(loadModeOf('cli')).toBe(DynamicLoadMode.BATCH);
    expect(deferredIdsFromDefinitions()).toContain('cli');
    expect(onDemandIdsFromDefinitions()).not.toContain('cli');
  });

  it('回归保护：名单内模块**没有** initialize()（否则必须重新分级）', () => {
    const withInitialize = PURE_ACCOUNTING_ON_DEMAND_MODULES.filter(
      (id) => MODULE_DEFINITIONS[id]?.initialize !== undefined
    );
    expect(withInitialize).toEqual([]);
  });
});
