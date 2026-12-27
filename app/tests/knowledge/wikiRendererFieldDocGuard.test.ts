/**
 * Issue #1584：WikiRenderer.renderFieldDoc 入参守卫。
 */
import { describe, expect, it } from 'bun:test';
import { WikiRenderer } from '@openliri/knowledge/wiki/WikiRenderer';

describe('WikiRenderer.renderFieldDoc 守卫', () => {
  it('null/缺 fields 不抛错；正常 schema 字段表不回归', async () => {
    const renderer = new WikiRenderer();
    const empty = await renderer.renderFieldDoc(null as never);
    expect(empty).toContain('| 字段 | 类型 | 必填 | 描述 |');

    const noFields = await renderer.renderFieldDoc({
      kind: 'person',
      displayName: '人物',
      description: 'd',
      fields: null,
    } as never);
    expect(noFields).toContain('| 字段 | 类型 | 必填 | 描述 |');

    const normal = await renderer.renderFieldDoc({
      kind: 'person',
      displayName: '人物',
      description: 'desc',
      fields: {
        name: {
          type: 'string',
          required: true,
          description: '名称',
        },
      },
    });
    expect(normal).toContain('### 人物（person）');
    expect(normal).toContain('desc');
    expect(normal).toContain('| name | string | 是 | 名称 |');
  });
});
