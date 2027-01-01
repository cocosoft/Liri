import { describe, expect, it } from 'bun:test';

import { InMemorySessionSeam } from '../../src/core/sessionSeam';

describe('InMemorySessionSeam (K2-0)', () => {
  it('appends, lists, projects and notifies per session', () => {
    const seam = new InMemorySessionSeam();
    const seen: Array<{ seq: number; type: string }> = [];
    const off = seam.subscribe('s1', (event) => {
      seen.push({ seq: event.seq, type: event.type });
    });
    const e1 = seam.append('s1', { type: 'turn/start', payload: { turn: 1 } });
    seam.append('s1', { type: 'tool/call', payload: { name: 'demo' } });
    seam.append('s2', { type: 'turn/start', payload: { turn: 1 } });
    expect(e1.seq).toBe(1);
    expect(seam.events('s1').map((e) => e.type)).toEqual(['turn/start', 'tool/call']);
    expect(seam.events('s2').map((e) => e.type)).toEqual(['turn/start']);
    expect(seen).toEqual([
      { seq: 1, type: 'turn/start' },
      { seq: 2, type: 'tool/call' },
    ]);
    const projected = seam.project('s1', {
      name: 'count',
      initial: 0,
      fold: (state) => state + 1,
    });
    expect(projected).toBe(2);
    off();
    seam.append('s1', { type: 'turn/end', payload: {} });
    expect(seen).toHaveLength(2);
  });
});
