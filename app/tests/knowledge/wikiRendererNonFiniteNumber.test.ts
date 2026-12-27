/**
 * Issue #1689：WikiRenderer 非有限数字输出 null。
 */
import { describe, expect, it } from 'bun:test';
import { WikiRenderer } from '@openliri/knowledge/wiki/WikiRenderer';

describe('WikiRenderer 非有限数字', () => {
  it('NaN/Infinity 输出 null；正常字段不回归', async () => {
    const md = await new WikiRenderer().render({
      kind: 'm',
      id: 'x',
      fields: {
        n: Number.NaN,
        inf: Infinity,
        count: 2,
        flag: true,
        name: 'A',
      },
    } as never);
    expect(md).toContain('n: null');
    expect(md).toContain('inf: null');
    expect(md).toContain('count: 2');
    expect(md).toContain('flag: true');
    expect(md).toContain('name: "A"');
    expect(md).not.toContain('n: NaN');
    expect(md).not.toContain('inf: Infinity');
  });
});
