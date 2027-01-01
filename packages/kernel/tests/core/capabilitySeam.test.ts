import { describe, expect, it } from 'bun:test';

import { EventLog, ScopedRegistry, defineCapability } from '../../src/core/capabilitySeam';

describe('Capability seam + EventLog (K1)', () => {
  it('defines capability keys and validates ids', () => {
    const tools = defineCapability<{ name: string }>('ctx.tools');
    expect(tools.id).toBe('ctx.tools');
    expect(() => defineCapability('bad id')).toThrow(/Invalid capability id/);
  });

  it('supports scoped registration, inheritance, override and disposal', async () => {
    const tools = defineCapability<{ name: string }>('ctx.tools');
    expect(tools.id).toBe('ctx.tools');
    const root = new ScopedRegistry<{ name: string }>('root');
    const rootDispose = root.register('default', { name: 'root-default' });
    expect(root.get('default').name).toBe('root-default');
    const child = root.createChild('agent:1');
    const childDispose = child.register('default', { name: 'agent-default' });
    expect(child.get('default').name).toBe('agent-default');
    expect(child.list().find((entry) => entry.key === 'default')?.scope).toBe('agent:1');
    expect(() => child.register('default', { name: 'dup' })).toThrow(/already registered/);
    childDispose();
    expect(child.get('default').name).toBe('root-default');
    rootDispose();
    expect(root.has('default')).toBe(false);
    await child.dispose();
    await root.dispose();
  });

  it('appends events, notifies subscribers and folds projections', () => {
    const log = new EventLog<'turn/start' | 'tool/call', { id: string }>();
    const seen: number[] = [];
    const off = log.subscribe((entry) => seen.push(entry.seq));
    log.append('turn/start', { id: 's1' });
    log.append('tool/call', { id: 't1' });
    expect(log.events().map((e) => [e.seq, e.type])).toEqual([
      [1, 'turn/start'],
      [2, 'tool/call'],
    ]);
    expect(seen).toEqual([1, 2]);
    const folded = log.fold(0, (state) => state + 1);
    expect(folded).toBe(2);
    off();
    log.append('tool/call', { id: 't2' });
    expect(seen).toEqual([1, 2]);
    log.clear();
    expect(log.events()).toEqual([]);
  });
});
