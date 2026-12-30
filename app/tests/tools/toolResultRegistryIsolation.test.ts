/**
 * ToolResultRegistry 防御性拷贝隔离回归（issue #2479）。
 */
import { describe, expect, it } from 'bun:test';
import { ToolResultRegistry } from '@openliri/tool/ToolResultRegistry';

describe('ToolResultRegistry 引用隔离（issue #2479）', () => {
  it('存储入参与查询返回值均与内部状态隔离', () => {
    const registry = new ToolResultRegistry();
    const args = { path: '/a', nested: { x: 1 } };
    const result = { result: { ok: true }, error: undefined };
    registry.storeResult('s', 'id', 'tool', args, result, 1);

    args.path = '/mutated';
    args.nested.x = 99;
    result.result.ok = false;

    const first = registry.getResult('s', 'id')!;
    expect(first.arguments).toEqual({ path: '/a', nested: { x: 1 } });
    expect(first.result.result).toEqual({ ok: true });

    first.arguments.path = '/hacked';
    (first.result.result as { ok: boolean }).ok = false;

    const second = registry.getResult('s', 'id')!;
    expect(second.arguments.path).toBe('/a');
    expect(second.result.result).toEqual({ ok: true });

    const found = registry.findByCallId('id')!;
    found.toolName = 'changed';
    expect(registry.findByCallId('id')?.toolName).toBe('tool');
    expect(registry.listBySession('s')[0]?.arguments.path).toBe('/a');
    expect(registry.listByRound('s', 1)[0]?.arguments.path).toBe('/a');
    expect(registry.listAll()[0]?.arguments.path).toBe('/a');
  });
});
