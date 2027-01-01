/**
 * K1：capability seam 与可回放事件日志原语。
 *
 * 对标 DSH 的 capability seams / session log 最小语义，保持 kernel 零 I/O：
 * - `defineCapability<T>()` + `ScopedRegistry<T>`：按 scope 注册/解析 provider，
 *   子 scope 继承父注册并可独立覆盖/撤销；
 * - `EventLog<E>`：append-only 事件序列 + 订阅 + fold 投影，为后续 session log /
 *   projection seam 提供可迁移原语；不持久化（持久化由 infra/app provider 注入）。
 *
 * 现有 DI / EventBus / session 实现保持不变。
 */

export interface CapabilityKey<T> {
  readonly id: string;
  readonly __type?: T;
}

export function defineCapability<T>(id: string): CapabilityKey<T> {
  if (!/^[A-Za-z0-9_.:-]+$/u.test(id)) {
    throw new Error(`Invalid capability id: ${id}`);
  }
  return { id } as CapabilityKey<T>;
}

export interface RegistryEntry<T> {
  readonly key: string;
  readonly value: T;
  readonly scope: string;
}

export class ScopedRegistry<T> {
  readonly scope: string;
  private readonly parent?: ScopedRegistry<T>;
  private readonly entries = new Map<string, T>();
  private readonly children = new Set<ScopedRegistry<T>>();
  private disposed = false;

  constructor(scope = 'root', parent?: ScopedRegistry<T>) {
    this.scope = scope;
    this.parent = parent;
    parent?.children.add(this);
  }

  register(key: string, value: T): () => void {
    this.assertActive();
    if (!key.trim()) throw new Error('Registry key must not be empty');
    if (this.entries.has(key)) {
      throw new Error(`Capability already registered in ${this.scope}: ${key}`);
    }
    this.entries.set(key, value);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.entries.get(key) === value) this.entries.delete(key);
    };
  }

  tryGet(key: string): T | undefined {
    if (this.entries.has(key)) return this.entries.get(key);
    return this.parent?.tryGet(key);
  }

  get(key: string): T {
    const value = this.tryGet(key);
    if (value === undefined) {
      throw new Error(
        `Capability not registered: ${key} (scope ${this.scope})`
      );
    }
    return value;
  }

  has(key: string): boolean {
    return this.tryGet(key) !== undefined;
  }

  /** 当前 scope 解析结果快照（子 scope 覆盖同 key）。 */
  list(): RegistryEntry<T>[] {
    const merged = new Map<string, RegistryEntry<T>>();
    const visit = (registry: ScopedRegistry<T>): void => {
      registry.parent && visit(registry.parent);
      for (const [key, value] of registry.entries) {
        merged.set(key, { key, value, scope: registry.scope });
      }
    };
    visit(this);
    return [...merged.values()].sort((a, b) => a.key.localeCompare(b.key));
  }

  createChild(scope: string): ScopedRegistry<T> {
    this.assertActive();
    return new ScopedRegistry<T>(scope, this);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const child of [...this.children]) {
      await child.dispose();
    }
    this.children.clear();
    this.parent?.children.delete(this);
    this.entries.clear();
  }

  private assertActive(): void {
    if (this.disposed) throw new Error(`Registry disposed: ${this.scope}`);
  }
}

export interface LoggedEvent<TType extends string, TPayload> {
  readonly seq: number;
  readonly type: TType;
  readonly payload: TPayload;
  readonly at: number;
}

export type EventProjector<E, S> = (state: S, event: E) => S;

export class EventLog<TType extends string = string, TPayload = unknown> {
  private readonly entries: LoggedEvent<TType, TPayload>[] = [];
  private readonly listeners = new Set<
    (entry: LoggedEvent<TType, TPayload>) => void
  >();
  private nextSeq = 1;

  append(type: TType, payload: TPayload): LoggedEvent<TType, TPayload> {
    const entry: LoggedEvent<TType, TPayload> = {
      seq: this.nextSeq++,
      type,
      payload,
      at: Date.now(),
    };
    this.entries.push(entry);
    for (const listener of [...this.listeners]) {
      listener(entry);
    }
    return entry;
  }

  events(): readonly LoggedEvent<TType, TPayload>[] {
    return this.entries;
  }

  subscribe(
    listener: (entry: LoggedEvent<TType, TPayload>) => void
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 从事件流折叠出投影状态；不修改日志。 */
  fold<S>(
    initial: S,
    project: EventProjector<LoggedEvent<TType, TPayload>, S>
  ): S {
    let state = initial;
    for (const entry of this.entries) {
      state = project(state, entry);
    }
    return state;
  }

  clear(): void {
    this.entries.length = 0;
    this.listeners.clear();
  }
}
