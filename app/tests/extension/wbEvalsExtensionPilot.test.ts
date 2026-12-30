/**
 * W3：wb-evals 官方 UI 扩展包试点 —— 包内 manifest/ui 通过 .liri-pack 校验，
 * 可由 marketplace 安装，经 fail-closed grant 后 enable/load/unload。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import {
  validateLiriPackLayout,
  type LiriPackFileContent,
} from '@openliri/workbench-pack';
import { ExtensionMarketplace } from '../../src/extension/ExtensionMarketplace';
import { WorkbenchExtensionHost } from '../../src/extension/WorkbenchExtensionHost';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const PACK_ROOT = join(REPO_ROOT, 'extensions', 'wb-evals');

function readPackFiles(): Record<string, LiriPackFileContent> {
  const files: Record<string, LiriPackFileContent> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = relative(PACK_ROOT, full).replace(/\\/g, '/');
      if (statSync(full).isDirectory()) walk(full);
      else files[rel] = readFileSync(full, 'utf8');
    }
  };
  walk(PACK_ROOT);
  return files;
}

describe('wb-evals 官方 UI 扩展包试点（W3）', () => {
  it('包布局合法且带签名，manifest 声明 iframe UI / 最小能力集', () => {
    const files = readPackFiles();
    const result = validateLiriPackLayout(files, { requireSignature: true });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.manifest?.id).toBe('openliri.wb-evals');
    expect(result.manifest?.workbench.ui.mode).toBe('iframe');
    expect(result.manifest?.workbench.ui.entry).toBe('/ui/index.html');
    expect(result.manifest?.capabilities).toEqual(['workbench.ui']);
    expect(result.digest?.startsWith('sha256:')).toBe(true);
  });

  it('UI 资源为纯静态页面，不引用宿主 store/凭据，只通过 postMessage 与宿主通信', () => {
    const html = readFileSync(join(PACK_ROOT, 'ui', 'index.html'), 'utf8');
    expect(html).toContain('window.parent.postMessage');
    expect(html).not.toContain('client/src/stores');
    expect(html).not.toContain('localStorage');
    expect(html).not.toContain('apiKey');
  });

  it('marketplace 安装后可 grant/enable/load/unload，未授权时 fail-closed', async () => {
    const host = new WorkbenchExtensionHost();
    const marketplace = new ExtensionMarketplace(host, {
      requireSignature: true,
    });
    const installed = marketplace.installPack(readPackFiles());
    expect(installed.ok).toBe(true);
    expect(host.getState('openliri.wb-evals')).toBe('installed');
    expect(host.enable('openliri.wb-evals').ok).toBe(false);
    expect(host.grant('openliri.wb-evals', ['workbench.ui']).ok).toBe(true);
    expect(host.enable('openliri.wb-evals').ok).toBe(true);
    expect((await host.load('openliri.wb-evals')).ok).toBe(true);
    expect(host.getState('openliri.wb-evals')).toBe('loaded');
    expect(await host.unload('openliri.wb-evals')).toBe(true);
    expect(host.getState('openliri.wb-evals')).toBeUndefined();
  });
});
