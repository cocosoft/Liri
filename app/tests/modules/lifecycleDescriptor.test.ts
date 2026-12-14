/**
 * A4-1 统一生命周期描述符（只读投影）测试
 */
import { describe, expect, it } from 'bun:test';
import {
  createLifecycleDescriptors,
  fromModuleDefinition,
} from '../../src/modules/lifecycleDescriptor';
import { MODULE_DEFINITIONS } from '../../src/modules/ModuleDefinitions';

describe('A4-1 统一生命周期描述符', () => {
  it('投影保留 id/依赖/钩子，并拷贝依赖数组（不共享引用）', () => {
    const def = MODULE_DEFINITIONS.mail!;
    const descriptor = fromModuleDefinition(def);
    expect(descriptor.id).toBe('mail');
    expect(descriptor.displayName).toBe(def.displayName);
    expect(descriptor.dependencies).toEqual(def.dependencies);
    expect(descriptor.dependencies).not.toBe(def.dependencies);
    expect(descriptor.optionalDependencies).toEqual(def.optionalDependencies);
    expect(descriptor.onReady).toBe(def.onReady);
    expect(descriptor.onDestroy).toBe(def.onDestroy);
  });

  it('兼容字段 initialize/destroy 不写入新契约（A0-4 结论）', () => {
    const cost = MODULE_DEFINITIONS.cost!;
    expect(typeof cost.initialize).toBe('function');
    const descriptor = fromModuleDefinition(cost) as unknown as Record<
      string,
      unknown
    >;
    expect(descriptor.initialize).toBeUndefined();
    expect(descriptor.destroy).toBeUndefined();
  });

  it('70 个模块全部可投影且 id 唯一', () => {
    const descriptors = createLifecycleDescriptors(MODULE_DEFINITIONS);
    expect(descriptors.size).toBe(70);
    expect(descriptors.size).toBe(Object.keys(MODULE_DEFINITIONS).length);
    expect(descriptors.has('core')).toBe(true);
    expect(descriptors.has('workflow')).toBe(true);
    expect(descriptors.get('calendar')?.onReady).toBe(
      MODULE_DEFINITIONS.calendar!.onReady
    );
  });
});
