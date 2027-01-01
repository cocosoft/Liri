import { describe, expect, it } from 'bun:test';
import { ScopedCloudCache } from '../src';

describe('ScopedCloudCache', () => {
  it('isolates account, tenant and user scopes and rejects late writes after invalidation', () => {
    const cache = new ScopedCloudCache<string>();
    const aliceTenantA = {
      accountId: 'alice',
      tenantId: 'tenant-a',
      userId: 'alice',
    };
    const aliceTenantB = {
      accountId: 'alice',
      tenantId: 'tenant-b',
      userId: 'alice',
    };
    const bob = {
      accountId: 'bob',
      tenantId: 'tenant-a',
      userId: 'bob',
    };
    const leaseA = cache.createLease(aliceTenantA);
    const leaseB = cache.createLease(aliceTenantB);
    expect(leaseA.set('data-a')).toBe(true);
    expect(leaseB.set('data-b')).toBe(true);
    expect(cache.set(bob, 'data-bob')).toBe(true);
    expect(cache.get(aliceTenantA)).toBe('data-a');
    expect(cache.get(aliceTenantB)).toBe('data-b');
    expect(cache.get(bob)).toBe('data-bob');

    const pending = cache.createLease(aliceTenantA);
    cache.invalidateScope(aliceTenantA);
    expect(pending.isCurrent()).toBe(false);
    expect(pending.set('late-response')).toBe(false);
    expect(cache.get(aliceTenantA)).toBeUndefined();
    expect(cache.get(bob)).toBe('data-bob');

    const pendingAccount = cache.createLease(bob);
    cache.invalidateAccount('bob');
    expect(pendingAccount.set('late-bob')).toBe(false);
    expect(cache.get(bob)).toBeUndefined();
    expect(cache.size).toBe(1);

    cache.clearAll();
    expect(cache.size).toBe(0);
    expect(cache.get(aliceTenantB)).toBeUndefined();
  });
});
