/**
 * 懒加载单例（**纯 HOF**）—— core 侧共享实现。
 *
 * 2026-09-30 由 infra 层（`utils/common.ts`）下沉至 core（G2 分层倒挂收口）：
 * 原实现被 core 侧 `core/Coordinator` 直接引用，构成 core → infra 倒挂（A 类台账，
 * 见 .trae/specs/layer-inversion-a-class-inventory.md §3.5.1）。
 * 本文件零依赖（置于模块根，跨模块消费方按 2 段路径直连避免 R03-002）；
 * `utils/common.ts` 保留同名转出 ⇒ `@modules/utils` 对外导出不变。
 */

/**
 * 创建懒加载单例 — 通过 Proxy 延迟实例化，首次访问属性时才创建
 * @param factory 实例工厂函数
 * @returns Proxy 包装的实例
 */
export function lazySingleton<T extends object>(factory: () => T): T {
  let instance: T | null = null;
  const getInstance = (): T => {
    if (!instance) instance = factory();
    return instance;
  };

  return new Proxy({} as T, {
    get(_, prop: string | symbol) {
      const target = getInstance();
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(_, prop: string | symbol, value: unknown) {
      const target = getInstance();
      return Reflect.set(target, prop, value, target);
    },
    has(_, prop: string | symbol) {
      return Reflect.has(getInstance(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(getInstance());
    },
    getOwnPropertyDescriptor(_, prop: string | symbol) {
      return Reflect.getOwnPropertyDescriptor(getInstance(), prop);
    },
    deleteProperty(_, prop: string | symbol) {
      return Reflect.deleteProperty(getInstance(), prop);
    },
    defineProperty(_, prop: string | symbol, descriptor: PropertyDescriptor) {
      return Reflect.defineProperty(getInstance(), prop, descriptor);
    },
  });
}
