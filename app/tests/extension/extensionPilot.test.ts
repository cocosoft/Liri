/**
 * T10：第一方扩展试点 wb-evals 按扩展协议迁移（不在核心启动期 import 扩展实现）。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { validateWorkbenchExtensionManifest } from '@openliri/workbench-sdk';
import {
  WB_EVALS_EXTENSION_ID,
  WB_EVALS_MANIFEST,
} from '@openliri/workbench-ext-evals';
import { WorkbenchExtensionHost } from '../../src/extension/WorkbenchExtensionHost';

const REPO_ROOT = join(import.meta.dir, '../../..');

describe('T10 第一方扩展试点 wb-evals', () => {
  it('manifest 通过 SDK 校验，且与包内 JSON 清单一致', () => {
    const result = validateWorkbenchExtensionManifest(WB_EVALS_MANIFEST);
    expect(result.ok).toBe(true);
    const json = JSON.parse(
      readFileSync(
        join(REPO_ROOT, 'packages/workbench-ext-evals/workbench.manifest.json'),
        'utf8'
      )
    ) as { id: string };
    expect(json.id).toBe(WB_EVALS_EXTENSION_ID);
  });

  it('host 按扩展协议 install/grant/enable/load，不在核心启动期静态 import', async () => {
    const host = new WorkbenchExtensionHost();
    expect(host.install(WB_EVALS_MANIFEST).ok).toBe(true);
    expect(host.enable(WB_EVALS_EXTENSION_ID).ok).toBe(false); // 未授权 workbench.ui
    expect(host.grant(WB_EVALS_EXTENSION_ID, ['workbench.ui']).ok).toBe(true);
    expect(host.enable(WB_EVALS_EXTENSION_ID).ok).toBe(true);
    expect((await host.load(WB_EVALS_EXTENSION_ID)).ok).toBe(true);
    expect(host.getState(WB_EVALS_EXTENSION_ID)).toBe('loaded');
    expect(await host.unload(WB_EVALS_EXTENSION_ID)).toBe(true);

    // 默认入口不静态 import 试点扩展包
    const mainEntry = readFileSync(join(REPO_ROOT, 'app/src/main.ts'), 'utf8');
    expect(mainEntry).not.toContain('@openliri/workbench-ext-evals');
  });
});
