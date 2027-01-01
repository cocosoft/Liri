/**
 * K0：最小 ServiceContext 原语。
 *
 * 对标 DSH/Cordis 的低层语义但保持零 I/O、零上层依赖：
 * - 服务标识 `ServiceKey` + 父作用域解析；
 * - 可逆副作用 `effect()`（LIFO 释放）；
 * - 极简 `inject` 插件挂载与回滚；
 * - 事件 dispatch 模式：emit / parallel / serial / bail / waterfall。
 *
 * 现有 DIContainer/EventBus/SPI 继续工作；本模块只提供可被后续迁移复用的
 * 最小契约，不替换现有实现。
 */

export interface ServiceKey<T> {
  readonly id: string;
  readonly __type?: T;
}

export function defineService<T>(id: string): ServiceKey<T> {
  if (!/^[A-Za-z0-9_.:-]+$/u.test(id)) {
    throw new Error(`Invalid service key: ${id}`);
  }
  return { id } as ServiceKey<T>;
}

export type Disposer = () => void | Promise<void>;

export interface ServicePluginContext {
  readonly scope: string;
  get<T>(key: ServiceKey<T>): T;
  has<T>(key: ServiceKey<T>): boolean;
  provide<T>(key: ServiceKey<T>, value: T): () => void;
  effect(
    fn: () => void | Disposer | Promise<void | Disposer>,
    label?: string
  ): Disposer;
  on(
    event: string,
    listener: (...args: unknown[]) => unknown,
    options?: { prepend?: boolean }
  ): Disposer;
  emit(event: string, ...args: unknown[]): void;
  parallel(event: string, ...args: unknown[]): Promise<void>;
  serial(event: string, ...args: unknown[]): Promise<unknown[]>;
  bail<T>(event: string, ...args: unknown[]): T | undefined;
  waterfall<T>(event: string, value: T, ...context: unknown[]): Promise<T>;
}

export interface ServicePlugin<TConfig = unknown> {
  readonly name: string;
  readonly inject?: readonly ServiceKey<unknown>[];
  apply(
    ctx: ServicePluginContext,
    config: TConfig
  ): void | Disposer | Promise<void | Disposer>;
}

interface Listener {
  readonly fn: (...args: unknown[]) => unknown;
}

export class ServiceContext implements ServicePluginContext {
  readonly scope: string;
  private readonly parent?: ServiceContext;
  private readonly services = new Map<string, unknown>();
  private readonly cleanups: Array<{ label: string; disposer: Disposer }> = [];
  private readonly listeners = new Map<string, Listener[]>();
  private disposed = false;

  constructor(scope = 'root', parent?: ServiceContext) {
    this.scope = scope;
    this.parent = parent;
  }

  get<T>(key: ServiceKey<T>): T {
    if (this.services.has(key.id)) return this.services.get(key.id) as T;
    if (this.parent) return this.parent.get(key);
    throw new Error(`Service not provided: ${key.id}`);
  }

  has<T>(key: ServiceKey<T>): boolean {
    return this.services.has(key.id) || (this.parent?.has(key) ?? false);
  }

  provide<T>(key: ServiceKey<T>, value: T): () => void {
    this.assertActive();
    this.services.set(key.id, value);
    const dispose = () => {
      if (this.services.get(key.id) === value) this.services.delete(key.id);
    };
    return this.effect(() => dispose, `provide:${key.id}`);
  }

  effect(
    fn: () => void | Disposer | Promise<void | Disposer>,
    label = 'effect'
  ): Disposer {
    this.assertActive();
    const result = fn();
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      throw new Error(`Async effect is not supported synchronously: ${label}`);
    }
    const disposer: Disposer =
      typeof result === 'function' ? (result as Disposer) : () => {};
    const record = { label, disposer };
    this.cleanups.push(record);
    let active = true;
    const release: Disposer = async () => {
      if (!active) return;
      active = false;
      const index = this.cleanups.indexOf(record);
      if (index >= 0) this.cleanups.splice(index, 1);
      await disposer();
    };
    // 返回的 dispose 同时承担 effect 自身释放；不额外记录重复项
    return release;
  }

  on(
    event: string,
    listener: (...args: unknown[]) => unknown,
    options: { prepend?: boolean } = {}
  ): Disposer {
    this.assertActive();
    const root = this.rootContext();
    const list = root.listeners.get(event) ?? [];
    const entry: Listener = { fn: listener };
    if (options.prepend) list.unshift(entry);
    else list.push(entry);
    root.listeners.set(event, list);
    let active = true;
    const off = () => {
      if (!active) return;
      active = false;
      const current = root.listeners.get(event);
      if (!current) return;
      const idx = current.indexOf(entry);
      if (idx >= 0) current.splice(idx, 1);
      if (current.length === 0) root.listeners.delete(event);
    };
    if (this !== root) {
      const release = this.effect(() => off, `on:${event}`);
      return async () => {
        off();
        await release();
      };
    }
    return off;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listenersFor(event)) {
      listener.fn(...args);
    }
  }

  async parallel(event: string, ...args: unknown[]): Promise<void> {
    await Promise.all(
      this.listenersFor(event).map((listener) =>
        Promise.resolve(listener.fn(...args))
      )
    );
  }

  async serial(event: string, ...args: unknown[]): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const listener of this.listenersFor(event)) {
      results.push(await listener.fn(...args));
    }
    return results;
  }

  bail<T>(event: string, ...args: unknown[]): T | undefined {
    for (const listener of this.listenersFor(event)) {
      const result = listener.fn(...args);
      if (result !== undefined) return result as T;
    }
    return undefined;
  }

  async waterfall<T>(
    event: string,
    value: T,
    ...context: unknown[]
  ): Promise<T> {
    const listeners = this.listenersFor(event);
    let index = -1;
    const next = async (current: T): Promise<T> => {
      index += 1;
      const listener = listeners[index];
      if (!listener) return current;
      let delegated = false;
      const continuation = async (replacement?: T): Promise<T> => {
        if (delegated) return replacement ?? current;
        delegated = true;
        return next(replacement ?? current);
      };
      const result = await listener.fn(current, ...context, continuation);
      if (result === undefined) return current;
      return result as T;
    };
    return next(value);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const failures: unknown[] = [];
    for (const record of [...this.cleanups].reverse()) {
      try {
        await record.disposer();
      } catch (error) {
        failures.push(error);
      }
    }
    this.cleanups.length = 0;
    this.listeners.clear();
    this.services.clear();
    if (failures.length > 0) {
      throw new Error(
        `ServiceContext dispose failed (${failures.length}): ${failures
          .map((e) => (e instanceof Error ? e.message : String(e)))
          .join('; ')}`
      );
    }
  }

  async mount<TConfig>(
    plugin: ServicePlugin<TConfig>,
    config: TConfig
  ): Promise<Disposer> {
    this.assertActive();
    for (const key of plugin.inject ?? []) {
      if (!this.has(key)) {
        throw new Error(
          `Plugin ${plugin.name} requires missing service: ${key.id}`
        );
      }
    }
    const child = new ServiceContext(`${this.scope}/${plugin.name}`, this);
    try {
      const result = await plugin.apply(child, config);
      if (typeof result === 'function') {
        child.effect(() => result, `plugin:${plugin.name}`);
      }
      return async () => {
        await child.dispose();
      };
    } catch (error) {
      await child.dispose();
      throw error;
    }
  }

  private listenersFor(event: string): Listener[] {
    return this.rootContext().listeners.get(event) ?? [];
  }

  private rootContext(): ServiceContext {
    let current: ServiceContext = this;
    while (current.parent) current = current.parent;
    return current;
  }

  private assertActive(): void {
    if (this.disposed)
      throw new Error(`ServiceContext disposed: ${this.scope}`);
  }
}
