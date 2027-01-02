import { describe, expect, it } from 'bun:test';
import {
  createStorageService,
  type StorageLike,
} from '@shared/utils/storageService';

class MemoryStorage implements StorageLike {
  readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

describe('#2968 统一 storage service', () => {
  it('命名空间 + 版本化 key，JSON 读写隔离', () => {
    const storage = new MemoryStorage();
    const svc = createStorageService(storage, {
      namespace: 'liri',
      version: 2,
    });
    expect(svc.key('draft')).toBe('liri:v2:draft');
    expect(svc.set('draft', { text: 'hi' })).toBe(true);
    expect(svc.get('draft', { text: '' })).toEqual({ text: 'hi' });
    expect(svc.setString('mode', 'simple')).toBe(true);
    expect(svc.getString('mode', null)).toBe('simple');
    expect(svc.remove('mode')).toBe(true);
    expect(svc.getString('mode', null)).toBeNull();
  });

  it('TTL 过期后读取返回 fallback 并清理 key', () => {
    const storage = new MemoryStorage();
    let now = 1_000;
    const svc = createStorageService(storage, { now: () => now });
    expect(svc.set('cache', 'v', 500)).toBe(true);
    expect(svc.get('cache', 'fallback')).toBe('v');
    now = 1_600;
    expect(svc.get('cache', 'fallback')).toBe('fallback');
    expect(storage.map.has('liri:v1:cache')).toBe(false);
  });

  it('legacyKey 一次性迁移：字符串与 JSON', () => {
    const storage = new MemoryStorage();
    storage.setItem('old-string', 'trusted');
    storage.setItem('old-json', JSON.stringify({ a: 1 }));
    const svc = createStorageService(storage);
    expect(svc.getString('string', null, { legacyKey: 'old-string' })).toBe(
      'trusted'
    );
    expect(storage.getItem('old-string')).toBeNull();
    expect(svc.getString('string', null)).toBe('trusted');
    expect(svc.get('json', null, { legacyKey: 'old-json' })).toEqual({ a: 1 });
    expect(storage.getItem('old-json')).toBeNull();
    expect(svc.get('json', null)).toEqual({ a: 1 });
  });

  it('sweepExpired / clearNamespace 只作用于当前命名空间版本', () => {
    const storage = new MemoryStorage();
    let now = 1_000;
    const svc = createStorageService(storage, {
      namespace: 'liri',
      version: 1,
      now: () => now,
    });
    svc.set('expired', 'x', 10);
    svc.set('alive', 'y', 10_000);
    now = 2_000;
    expect(svc.sweepExpired()).toBe(1);
    expect(svc.get('alive', null)).toBe('y');
    storage.setItem('other:v1:keep', '{}');
    storage.setItem('liri:v2:keep', '{}');
    expect(svc.clearNamespace()).toBe(1);
    expect(storage.getItem('other:v1:keep')).toBe('{}');
    expect(storage.getItem('liri:v2:keep')).toBe('{}');
  });

  it('损坏 envelope 与 storage 异常 fail-safe', () => {
    const storage = new MemoryStorage();
    storage.setItem('liri:v1:bad', '{not-json');
    const svc = createStorageService(storage);
    expect(svc.get('bad', 'fallback')).toBe('fallback');
    expect(storage.map.has('liri:v1:bad')).toBe(false);
    const throwing: StorageLike = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    const safe = createStorageService(throwing);
    expect(safe.get('x', 42)).toBe(42);
    expect(safe.set('x', 1)).toBe(false);
  });
});
