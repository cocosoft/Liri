// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * §12（2026-12-01）：`externalDeps` 的 **app 锚点**解析。
 *
 * 背景（真机 `session_mx4v3ldr139883a1e9`）：workspace 只含 `packages/*`，app 依赖装在
 * `app/node_modules`；`main.ts` 启动后 `chdir(仓库根)` ⇒ 从 `packages/**` 解析
 * `playwright-core` 失败（包其实已安装）。`getDevAppRequire()` 按 `app/package.json`
 * 锚定再试一次。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { getDevAppRequire } from '@openliri/infra/utils/externalDeps';
import { resolveProjectRoot } from '@openliri/infra/environment';

const appRoot = join(resolveProjectRoot(), 'app');

describe('externalDeps · app 锚点（§12）', () => {
  it('锚点文件存在（app/package.json）', () => {
    expect(existsSync(join(appRoot, 'package.json'))).toBe(true);
  });

  it.skipIf(!existsSync(join(appRoot, 'node_modules', 'playwright-core')))(
    '能解析 app/node_modules 下的运行时依赖',
    () => {
      expect(getDevAppRequire().resolve('playwright-core')).toContain(
        join('app', 'node_modules')
      );
    }
  );
});
