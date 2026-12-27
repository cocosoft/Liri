/**
 * Issue #1591：WikiRenderer 异常字段值安全序列化。
 */
import { describe, expect, it } from 'bun:test';
import { WikiRenderer } from '@openliri/knowledge/wiki/WikiRenderer';

describe('WikiRenderer 异常字段值', () => {
  it('BigInt/循环对象安全降级；正常字段输出不回归', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const renderer = new WikiRenderer();
    const md = await renderer.render({
      kind: 'thing',
      id: 'x',
      fields: {
        big: 1n as never,
        cyclic,
        arr: [1n as never],
      },
    } as never);
    expect(md).toContain('big: "1"');
    expect(md).toContain('cyclic:');
    expect(md).toContain('arr:');

    const normal = await renderer.render({
      kind: 'thing',
      id: 'y',
      fields: {
        name: 'Alice',
        count: 2,
        flag: true,
        list: ['a', 'b'],
      },
    });
    expect(normal).toContain('name: "Alice"');
    expect(normal).toContain('count: 2');
    expect(normal).toContain('flag: true');
    expect(normal).toContain('list: ["a", "b"]');
  });
});
