/**
 * W5/W6：官方扩展包安装服务（目录 → 安装 → 授权 → 启停 → 卸载/清理）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { ExtensionInstallService } from '../../src/extension/ExtensionInstallService';
import { ExtensionMarketplace } from '../../src/extension/ExtensionMarketplace';
import { ExtensionStorage } from '../../src/extension/ExtensionStorage';
import { WorkbenchExtensionHost } from '../../src/extension/WorkbenchExtensionHost';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const TEMP_DIRS: string[] = [];

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createService() {
  const host = new WorkbenchExtensionHost();
  const marketplace = new ExtensionMarketplace(host, {
    requireSignature: true,
  });
  const service = new ExtensionInstallService(host, marketplace, {
    extensionsRoot: join(REPO_ROOT, 'extensions'),
  });
  return { host, service };
}

describe('ExtensionInstallService（W5/W6）', () => {
  it('目录列出官方包；安装后需显式授权才能启用，诊断可读', async () => {
    const { host, service } = createService();
    const catalog = service.listCatalog();
    expect(catalog.map((item) => item.id)).toContain('openliri.wb-tts');
    expect(
      catalog.find((item) => item.id === 'openliri.wb-tts')?.installed
    ).toBe(false);
    expect(
      catalog.find((item) => item.id === 'openliri.wb-tts')?.sizeBytes
    ).toBeGreaterThan(0);

    const installed = service.installOfficial('openliri.wb-tts');
    expect(installed.ok).toBe(true);
    expect(host.getState('openliri.wb-tts')).toBe('installed');
    expect(
      service.listCatalog().find((item) => item.id === 'openliri.wb-tts')
        ?.installed
    ).toBe(true);

    expect(service.enable('openliri.wb-tts').ok).toBe(false);
    expect(service.approve('openliri.wb-tts').ok).toBe(true);
    expect(service.enable('openliri.wb-tts').ok).toBe(true);
    expect((await service.load('openliri.wb-tts')).ok).toBe(true);
    expect(service.getDiagnostics().loaded).toContain('openliri.wb-tts');
    const audit = service.getDiagnostics().marketplaceAudit;
    expect(audit.some((event) => event.action === 'review')).toBe(true);
    expect(audit.some((event) => event.action === 'install')).toBe(true);
    expect((await service.disable('openliri.wb-tts')).ok).toBe(true);
    expect(host.getState('openliri.wb-tts')).toBe('installed');
    expect(service.getDiagnostics().loaded).not.toContain('openliri.wb-tts');
    expect(service.enable('openliri.wb-tts').ok).toBe(true);
    expect(host.getState('openliri.wb-tts')).toBe('enabled');
  });

  it('读取官方 UI 静态资源并拒绝路径穿越', () => {
    const { service } = createService();
    const html = service.readUiAsset('openliri.wb-tts', 'index.html');
    expect(html.ok).toBe(true);
    if (html.ok) {
      expect(html.contentType).toContain('text/html');
      expect(html.text).toContain('window.parent.postMessage');
    }
    expect(
      service.readUiAsset('openliri.wb-tts', '../workbench.manifest.json').ok
    ).toBe(false);
    expect(service.readUiAsset('openliri.wb-tts', 'missing.html').ok).toBe(
      false
    );
    expect(service.readUiAsset('missing.pack', 'index.html').ok).toBe(false);
  });

  it('检查来源返回签名/权限摘要；更新后可回滚到上一版本', async () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-ext-root-'));
    TEMP_DIRS.push(root);
    cpSync(join(REPO_ROOT, 'extensions', 'wb-tts'), join(root, 'wb-tts'), {
      recursive: true,
    });
    const host = new WorkbenchExtensionHost();
    const marketplace = new ExtensionMarketplace(host, {
      requireSignature: true,
    });
    const service = new ExtensionInstallService(host, marketplace, {
      extensionsRoot: root,
    });
    const inspection = await service.inspectSource(
      join(REPO_ROOT, 'extensions', 'wb-tts')
    );
    expect(inspection.ok).toBe(true);
    if (inspection.ok) {
      expect(inspection.id).toBe('openliri.wb-tts');
      expect(inspection.publisher).toBe('openliri');
      expect(inspection.signature).toBe('present');
      expect(inspection.capabilities).toContain('workbench.ui');
      expect(inspection.digest).toBeTruthy();
    }

    expect(service.installOfficial('openliri.wb-tts').ok).toBe(true);
    const manifestPath = join(root, 'wb-tts', 'workbench.manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      version: string;
    };
    manifest.version = '1.1.0';
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const updated = await service.updateOfficial('openliri.wb-tts');
    expect(updated.ok).toBe(true);
    expect(updated.rollbackAvailable).toBe(true);
    expect(
      host.list().find((record) => record.manifest.id === 'openliri.wb-tts')
        ?.manifest.version
    ).toBe('1.1.0');
    const rolledBack = await service.rollbackOfficial('openliri.wb-tts');
    expect(rolledBack.ok).toBe(true);
    expect(
      host.list().find((record) => record.manifest.id === 'openliri.wb-tts')
        ?.manifest.version
    ).toBe('1.0.0');
  });

  it('GitHub 来源默认关闭，显式开发开关未开启时返回结构化错误', async () => {
    const { service } = createService();
    const inspected = await service.inspectSource('github:openliri/wb-tts');
    expect(inspected.ok).toBe(false);
    if (!inspected.ok) {
      expect(inspected.errors[0]).toContain('LIRI_ALLOW_GITHUB_PACKS');
    }
    const installed = await service.installFromSource('github:openliri/wb-tts');
    expect(installed.ok).toBe(false);
    expect(installed.errors?.[0]).toContain('LIRI_ALLOW_GITHUB_PACKS');
  });

  it('未知官方包安装返回结构化错误；卸载可按选项清理作用域数据', async () => {
    const { host, service } = createService();
    expect(service.installOfficial('missing.pack').ok).toBe(false);

    const storageBase = mkdtempSync(join(tmpdir(), 'liri-ext-store-'));
    TEMP_DIRS.push(storageBase);
    expect(service.installOfficial('openliri.wb-evals').ok).toBe(true);
    expect(service.approve('openliri.wb-evals').ok).toBe(true);
    expect(service.enable('openliri.wb-evals').ok).toBe(true);
    await service.load('openliri.wb-evals');
    const storage = new ExtensionStorage(storageBase, 'openliri.wb-evals');
    await storage.set('draft', { ok: true });
    expect(existsSync(join(storageBase, 'openliri.wb-evals'))).toBe(true);

    expect(
      await service.uninstall('openliri.wb-evals', {
        purgeData: true,
        storageBaseDir: storageBase,
      })
    ).toBe(true);
    expect(host.getState('openliri.wb-evals')).toBeUndefined();
    expect(existsSync(join(storageBase, 'openliri.wb-evals'))).toBe(false);
  });
});
