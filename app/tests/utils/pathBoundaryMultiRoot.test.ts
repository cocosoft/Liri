/**
 * B1（2026-10-30，issue #35）：会话工作区**多根**判定的纯函数回归。
 *
 * 背景（真机 72h）：`工具路径越界，已拒绝执行（会话工作区严格边界）` 105 次，
 * 全部是模型指向用户真正要分析的目录（`E:\...\PY_APP`），而会话工作区只有
 * `LiriProjects\proj_*` ⇒ 单根 + 越界即死。
 *
 * 本组用例只验证纯函数：
 *  - 任一根之内 ⇒ 通过；
 *  - 全部根外 ⇒ 越界（fail-closed，**不因多根而放宽**）；
 *  - 单根调用 `findWorkspaceEscape` 与旧实现同口径（回归保护）。
 */
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  findWorkspaceEscape,
  findWorkspaceEscapeInRoots,
} from '@openliri/infra/utils/toolContract/pathBoundary';

// 跨平台绝对路径：原用例写死 `C:\`/`E:\`/`D:\`，在 Linux/macOS 上 `path.resolve`
// 视为相对路径 ⇒ 越界判定全线失效（CI 红在真实根因上，不在断言口径）。
const ROOT_A = join(tmpdir(), 'liri-proj-a');
const ROOT_B = join(tmpdir(), 'liri-proj-b');
const OUTSIDE = join(tmpdir(), 'liri-outside', 'secrets', 'a.txt');

/** 真实路径解析注入：原样返回（本组不涉及符号链接） */
const identity = (p: string): string => p;

describe('findWorkspaceEscapeInRoots：多根判定', () => {
  it('命中第二根 ⇒ 不判越界', () => {
    const escape = findWorkspaceEscapeInRoots(
      [ROOT_A, ROOT_B],
      { path: join(ROOT_B, 'dev_docs', 'x.md') },
      { realPath: identity }
    );
    expect(escape).toBeNull();
  });

  it('全部根外 ⇒ 仍判越界（不放宽）', () => {
    const escape = findWorkspaceEscapeInRoots(
      [ROOT_A, ROOT_B],
      { path: OUTSIDE },
      { realPath: identity }
    );
    expect(escape).not.toBeNull();
    expect(escape?.via).toBe('lexical');
    expect(escape?.value).toBe(OUTSIDE);
  });

  it('相对路径按**首根**解析（与单根口径一致）', () => {
    const inside = findWorkspaceEscapeInRoots(
      [ROOT_A, ROOT_B],
      { path: 'src/index.ts' },
      { realPath: identity }
    );
    expect(inside).toBeNull();

    const escape = findWorkspaceEscapeInRoots(
      [ROOT_A, ROOT_B],
      { path: '../outside.txt' },
      { realPath: identity }
    );
    expect(escape?.via).toBe('lexical');
  });

  it('真实路径展开后仍在任一根内 ⇒ 通过；全部根外 ⇒ symlink', () => {
    const linkPath = join(ROOT_A, 'link');
    const escape = findWorkspaceEscapeInRoots(
      [ROOT_A, ROOT_B],
      { path: linkPath },
      { realPath: (p) => (p === linkPath ? OUTSIDE : p) }
    );
    expect(escape?.via).toBe('symlink');
  });

  it('空根列表 ⇒ 不判（调用方应回落单根）', () => {
    expect(
      findWorkspaceEscapeInRoots([], { path: OUTSIDE }, { realPath: identity })
    ).toBeNull();
  });

  it('工作区内以 .. 开头的合法名称（如 ..cache/x）⇒ 不误判越界（#1881）', () => {
    for (const rel of ['..cache/x', '...file', 'src/..data/a.ts']) {
      expect(
        findWorkspaceEscape(ROOT_A, { path: rel }, { realPath: identity })
      ).toBeNull();
    }
    // 真正的上一级仍拒绝
    expect(
      findWorkspaceEscape(ROOT_A, { path: '../x' }, { realPath: identity })?.via
    ).toBe('lexical');
  });

  it('单根调用与旧实现同口径（回归保护）', () => {
    expect(
      findWorkspaceEscape(ROOT_A, { path: 'src/a.ts' }, { realPath: identity })
    ).toBeNull();
    expect(
      findWorkspaceEscape(ROOT_A, { path: OUTSIDE }, { realPath: identity })
        ?.via
    ).toBe('lexical');
    const linkPath = join(ROOT_A, 'link');
    expect(
      findWorkspaceEscape(
        ROOT_A,
        { path: linkPath },
        { realPath: (p) => (p === linkPath ? OUTSIDE : p) }
      )?.via
    ).toBe('symlink');
  });
});

/**
 * issue #2288：边界判定必须看得到**嵌套**路径参数。
 *
 * 批量 / 媒体工具把真正的落点放在 `operations[]` 里（`outputPath` / `inputPath`），
 * 只读顶层键的实现看不见 ⇒ 越界写入绕过工作区边界。
 */
describe('findWorkspaceEscapeInRoots：嵌套路径参数（#2288）', () => {
  const OUTSIDE_IMAGE = join(tmpdir(), 'liri-outside', 'img', 'x.png');

  it('operations[].outputPath 越界 ⇒ 命中，key 为嵌套路径', () => {
    const escape = findWorkspaceEscapeInRoots(
      [ROOT_A],
      {
        action: 'batch',
        operations: [{ action: 'resize', outputPath: OUTSIDE_IMAGE }],
      },
      { realPath: identity }
    );
    expect(escape?.key).toBe('operations[0].outputPath');
    expect(escape?.value).toBe(OUTSIDE_IMAGE);
    expect(escape?.resolved).toBe(OUTSIDE_IMAGE);
    expect(escape?.via).toBe('lexical');
  });

  it('顶层 outputPath 越界 ⇒ 命中（issue #2288 新增键）', () => {
    const escape = findWorkspaceEscapeInRoots(
      [ROOT_A],
      { outputPath: OUTSIDE_IMAGE },
      { realPath: identity }
    );
    expect(escape?.key).toBe('outputPath');
    expect(escape?.via).toBe('lexical');
  });

  it('路径键下的字符串整组（file_path[]）⇒ 越界项命中', () => {
    const escape = findWorkspaceEscapeInRoots(
      [ROOT_A],
      { file_path: [join(ROOT_A, 'a.png'), OUTSIDE_IMAGE] },
      { realPath: identity }
    );
    expect(escape?.key).toBe('file_path[1]');
    expect(escape?.via).toBe('lexical');
  });

  it('嵌套路径在根内 ⇒ 不判越界（不误伤批量输出）', () => {
    expect(
      findWorkspaceEscapeInRoots(
        [ROOT_A],
        { operations: [{ outputPath: join(ROOT_A, 'out', 'x.png') }] },
        { realPath: identity }
      )
    ).toBeNull();
    expect(
      findWorkspaceEscapeInRoots(
        [ROOT_A],
        { operations: [{ outputPath: 'out/x.png' }] },
        { realPath: identity }
      )
    ).toBeNull();
  });
});
