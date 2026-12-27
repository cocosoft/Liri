/**
 * Issue #1601：WikiRenderer 出边 attributes 安全序列化。
 */
import { describe, expect, it } from 'bun:test';
import { WikiRenderer } from '@openliri/knowledge/wiki/WikiRenderer';

describe('WikiRenderer 边属性序列化', () => {
  it('BigInt/循环属性安全降级；正常属性输出不回归', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const renderer = new WikiRenderer();
    const md = await renderer.render({
      kind: 'thing',
      id: 'x',
      fields: {},
      outboundEdges: [
        {
          from: 'x',
          to: 'y',
          type: 'rel',
          attributes: { big: 1n, cyclic },
        },
      ],
    } as never);
    expect(md).toContain('属性:');

    const normal = await renderer.render({
      kind: 'thing',
      id: 'x',
      fields: {},
      outboundEdges: [
        {
          from: 'x',
          to: 'y',
          type: 'rel',
          attributes: { k: 'v' },
        },
      ],
    } as never);
    expect(normal).toContain('  - 属性: {"k":"v"}');
  });
});
