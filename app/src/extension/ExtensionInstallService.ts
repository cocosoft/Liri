/**
 * W5/W6：官方扩展包安装服务。
 *
 * 组合官方目录、`.liri-pack` 校验安装、显式授权与扩展生命周期；供后续 HTTP/CLI/UI
 * 复用。所有权限必须先由 `approve()` 显式授予，未授权 enable 仍 fail-closed。
 */

import { join } from 'node:path';
import { ExtensionMarketplace } from './ExtensionMarketplace';
import { ExtensionStorage } from './ExtensionStorage';
import { getOfficialPackCatalog } from './OfficialPackCatalog';
import { WorkbenchExtensionHost } from './WorkbenchExtensionHost';

export interface ExtensionInstallServiceOptions {
  extensionsRoot: string;
  requireSignature?: boolean;
}

export interface InstalledCatalogItem {
  id: string;
  label: string;
  dir: string;
  capabilities: readonly string[];
  permissions: readonly string[];
  stage: string;
  installed: boolean;
  state?: string;
}

export interface ExtensionUninstallOptions {
  purgeData?: boolean;
  storageBaseDir?: string;
}

export class ExtensionInstallService {
  constructor(
    private readonly host: WorkbenchExtensionHost,
    private readonly marketplace: ExtensionMarketplace,
    private readonly options: ExtensionInstallServiceOptions
  ) {}

  listCatalog(): InstalledCatalogItem[] {
    const records = new Map(
      this.host.list().map((record) => [record.manifest.id, record])
    );
    return getOfficialPackCatalog().map((entry) => {
      const record = records.get(entry.id);
      return {
        id: entry.id,
        label: entry.label,
        dir: entry.dir,
        capabilities: [...entry.capabilities],
        permissions: [...entry.permissions],
        stage: entry.stage,
        installed: Boolean(record),
        ...(record ? { state: record.state } : {}),
      };
    });
  }

  installOfficial(id: string): { ok: boolean; id?: string; errors?: string[] } {
    const entry = getOfficialPackCatalog().find((item) => item.id === id);
    if (!entry) {
      return { ok: false, errors: [`unknown official pack: ${id}`] };
    }
    const dir = entry.dir.startsWith('extensions/')
      ? entry.dir.slice('extensions/'.length)
      : entry.dir;
    return this.marketplace.installPackFromDirectory(
      join(this.options.extensionsRoot, dir),
      { requireSignature: this.options.requireSignature ?? true }
    );
  }

  approve(id: string): { ok: boolean; errors?: string[] } {
    const record = this.host
      .list()
      .find((candidate) => candidate.manifest.id === id);
    if (!record) {
      return { ok: false, errors: [`extension not installed: ${id}`] };
    }
    const grants = [
      ...(record.manifest.capabilities ?? []),
      ...(record.manifest.permissions ?? []),
    ];
    return this.host.grant(id, grants);
  }

  enable(id: string): { ok: boolean; errors?: string[] } {
    return this.host.enable(id);
  }

  async load(id: string): Promise<{ ok: boolean; errors?: string[] }> {
    return this.host.load(id);
  }

  async disable(id: string): Promise<{ ok: boolean; errors?: string[] }> {
    return this.host.disable(id);
  }

  async uninstall(
    id: string,
    options: ExtensionUninstallOptions = {}
  ): Promise<boolean> {
    const ok = await this.host.unload(id);
    if (ok && options.purgeData && options.storageBaseDir) {
      const storage = new ExtensionStorage(options.storageBaseDir, id);
      await storage.purge();
    }
    return ok;
  }

  getDiagnostics(): ReturnType<WorkbenchExtensionHost['getDiagnostics']> {
    return this.host.getDiagnostics();
  }
}
