// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `resolveAppTypescriptSdk`（B1，2026-12-02）。
 *
 * 锁定两件事：
 * ① 本仓 app 布局 ⇒ 返回 `app/` 作为 cwd 与 `node_modules/typescript/lib`（含 tsserver.js）；
 * ② 普通目录（无该布局）⇒ `undefined`，即不改默认 cwd / 工作区解析行为。
 */

import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveAppTypescriptSdk } from '@openliri/tool-code';

const repoRoot = ['..', '.']
  .map((d) => resolve(process.cwd(), d))
  .find((root) =>
    existsSync(
      join(root, 'app', 'node_modules', 'typescript', 'lib', 'tsserver.js')
    )
  );

describe('resolveAppTypescriptSdk（B1）', () => {
  it('仓库 app 布局 ⇒ 返回 app cwd 与 typescript/lib', () => {
    expect(repoRoot).toBeDefined();
    const sdk = resolveAppTypescriptSdk(repoRoot!);
    expect(sdk).toBeDefined();
    expect(sdk!.cwd).toBe(join(repoRoot!, 'app'));
    expect(sdk!.tsdk).toBe(
      join(repoRoot!, 'app', 'node_modules', 'typescript', 'lib')
    );
    expect(existsSync(join(sdk!.tsdk, 'tsserver.js'))).toBe(true);
  });

  it('无 app 布局 ⇒ undefined（不改默认行为）', () => {
    expect(
      resolveAppTypescriptSdk(join(repoRoot!, 'packages'))
    ).toBeUndefined();
  });
});
