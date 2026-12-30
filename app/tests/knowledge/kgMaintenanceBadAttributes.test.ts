/**
 * 图谱边损坏 attributes JSON 容错回归（issue #2258）。
 */
import { describe, expect, it } from 'bun:test';
import { edgeRowToEdge } from '@openliri/knowledge/graph/kgMaintenance';

const base = {
  edge_id: 'e1',
  from_id: 'd:person:a',
  to_id: 'd:org:b',
  edge_type: 'works_for',
  direction: 'directed' as const,
  domain: 'd',
  created_at: 1,
  updated_at: 2,
};

describe('edgeRowToEdge attributes 容错（issue #2258）', () => {
  it('损坏 JSON / 非对象 JSON 回退空对象，合法对象保留', () => {
    expect(edgeRowToEdge({ ...base, attributes: '{bad' }).attributes).toEqual(
      {}
    );
    expect(edgeRowToEdge({ ...base, attributes: '[]' }).attributes).toEqual({});
    expect(edgeRowToEdge({ ...base, attributes: '"str"' }).attributes).toEqual(
      {}
    );
    expect(
      edgeRowToEdge({ ...base, attributes: '{"a":1}' }).attributes
    ).toEqual({ a: 1 });
    expect(edgeRowToEdge({ ...base, attributes: { b: 2 } }).attributes).toEqual(
      { b: 2 }
    );
  });
});
