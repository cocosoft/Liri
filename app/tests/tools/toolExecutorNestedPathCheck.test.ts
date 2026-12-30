/**
 * issue #2288：执行前安全检查必须**递归**扫描路径参数。
 *
 * 背景：`performSecurityCheck` 此前只遍历顶层键名，且要求 `key.includes('path') ||
 * key.includes('file')`。批量 / 媒体工具把真正的落点放在 `operations[]`、`files[]`
 * 或 `metadata` 里 ⇒ 形如 `{ operations: [{ outputPath: '../../x' }] }` 的越界入参
 * 直接绕过执行前扫描（权限层的路径闸同样只读顶层）。
 *
 * 本组用例锁定：嵌套 / 数组 / 深层的路径参数一旦含 `../` 即判不安全，
 * 正常值（相对路径、绝对路径、URL）零误伤，循环引用不死循环。
 */
import { describe, expect, it } from 'bun:test';

import { ToolExecutor } from '../../src/tools/ToolExecutor';

interface SecurityCheckResult {
  safe: boolean;
  warnings: string[];
  errors: string[];
}

/** 走真实 `performSecurityCheck`（protected ⇒ 通过类型断言访问，参考 issue 复现方式） */
function securityCheck(input: Record<string, unknown>): SecurityCheckResult {
  const executor = new ToolExecutor(undefined, undefined, false, false);
  const run = (
    executor as unknown as {
      performSecurityCheck: (
        tool: unknown,
        input: Record<string, unknown>
      ) => SecurityCheckResult;
    }
  )['performSecurityCheck'];
  return run.call(executor, { name: 'x', sandboxLevel: 'execution' }, input);
}

describe('#2288 performSecurityCheck：嵌套路径参数递归检出', () => {
  it('数组内的对象路径（files[].path）⇒ 不安全', () => {
    const result = securityCheck({ files: [{ path: '../../etc/passwd' }] });
    expect(result.safe).toBe(false);
    expect(result.errors.join(' ')).toContain('Path traversal');
  });

  it('字符串数组（paths[]）⇒ 不安全', () => {
    const result = securityCheck({ paths: ['../../etc/passwd'] });
    expect(result.safe).toBe(false);
    expect(result.errors.join(' ')).toContain('Path traversal');
  });

  it('嵌套对象（metadata.file_path）⇒ 不安全', () => {
    const result = securityCheck({
      metadata: { file_path: '../../etc/passwd' },
    });
    expect(result.safe).toBe(false);
    expect(result.errors.join(' ')).toContain('Path traversal');
  });

  it('深层嵌套（a.b.output_path）⇒ 不安全，错误文案带嵌套 key', () => {
    const result = securityCheck({ a: { b: { output_path: '../../x' } } });
    expect(result.safe).toBe(false);
    expect(result.errors.join(' ')).toContain('Path traversal');
    expect(result.errors.join(' ')).toContain('a.b.output_path');
  });

  it('媒体工具的 operations[].outputPath ⇒ 不安全', () => {
    const result = securityCheck({
      action: 'batch',
      operations: [{ action: 'resize', outputPath: '../../escape.png' }],
    });
    expect(result.safe).toBe(false);
    expect(result.errors.join(' ')).toContain('operations[0].outputPath');
  });
});

describe('#2288 performSecurityCheck：正常值零误伤', () => {
  it.each(['src/index.ts', '/tmp/ok.png', 'https://example.com/a.png'])(
    '安全值 %s ⇒ 安全',
    (value) => {
      const result = securityCheck({ file_path: value });
      expect(result.safe).toBe(true);
      expect(result.errors).toEqual([]);
    }
  );

  it('嵌套内的安全值同样不误伤', () => {
    const result = securityCheck({
      operations: [{ outputPath: 'out/ok.png' }],
      files: [{ path: 'src/index.ts' }],
    });
    expect(result.safe).toBe(true);
  });
});

describe('#2288 performSecurityCheck：健壮性', () => {
  it('循环引用对象不死循环，且仍能检出', () => {
    const cyclic: Record<string, unknown> = { path: '../../x' };
    cyclic.self = cyclic;
    const result = securityCheck(cyclic);
    expect(result.safe).toBe(false);
    expect(result.errors.join(' ')).toContain('Path traversal');
  });

  it('超深嵌套（超过深度上限）不抛错', () => {
    let deep: Record<string, unknown> = { path: '../../x' };
    for (let i = 0; i < 20; i += 1) deep = { child: deep };
    expect(() => securityCheck(deep)).not.toThrow();
  });

  it('非路径键的同名值不判定（键名不含 path/file 且不在 PATH_ARG_KEYS）', () => {
    const result = securityCheck({ prompt: '../../etc/passwd' });
    expect(result.safe).toBe(true);
  });
});
