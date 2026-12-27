/**
 * Issue #1282：KnowledgeConfig.update 非对象 partial 安全无操作。
 */
import { describe, expect, it } from 'bun:test';
import { KnowledgeConfig } from '@openliri/knowledge/KnowledgeConfig';

describe('KnowledgeConfig.update 入参守卫', () => {
  it('非对象 partial 无操作；非法嵌套值不污染；正常更新生效', () => {
    const cfg = new KnowledgeConfig();
    const before = cfg.toJSON();

    expect(cfg.update(null as never)).toEqual(before);
    expect(cfg.update(undefined as never)).toEqual(before);
    expect(cfg.update([] as never)).toEqual(before);

    const afterBad = cfg.update({ search: 'bad' as never });
    expect(afterBad).toEqual(before);

    const updated = cfg.update({ linter: { staleDays: 30 } } as never);
    expect(updated.linter.staleDays).toBe(30);
    expect(cfg.linter.staleDays).toBe(30);
  });
});
