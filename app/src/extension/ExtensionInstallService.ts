/**
 * W5/W6：官方扩展包安装服务。
 *
 * 组合官方目录、`.liri-pack` 校验安装、显式授权与扩展生命周期；供后续 HTTP/CLI/UI
 * 复用。所有权限必须先由 `approve()` 显式授予，未授权 enable 仍 fail-closed。
 */

import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import {
  parsePackSource,
  validateLiriPackLayout,
} from '@openliri/workbench-pack';
import { ExtensionMarketplace } from './ExtensionMarketplace';
import { fetchGithubPackWithGit } from './GithubPackFetcher';
import { readPackDirectory } from './PackDirectoryLoader';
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
  /** 签名审核元数据（只展示发布者与是否声明签名，不暴露原始签名值） */
  publisher?: string;
  signature?: 'present' | 'missing';
  /** 目录包实际磁盘大小（字节；安装提示展示用，非伪造） */
  sizeBytes?: number;
}

export type ExtensionSourceInspection =
  | {
      ok: true;
      id: string;
      name: string;
      version: string;
      moduleId: string;
      capabilities: string[];
      permissions: string[];
      publisher?: string;
      signature: 'present' | 'missing';
      digest?: string;
    }
  | { ok: false; errors: string[] };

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
      const integrity = this.readCatalogIntegrity(entry.dir);
      return {
        id: entry.id,
        label: entry.label,
        dir: entry.dir,
        capabilities: [...entry.capabilities],
        permissions: [...entry.permissions],
        stage: entry.stage,
        installed: Boolean(record),
        ...(record ? { state: record.state } : {}),
        ...integrity,
        ...this.readCatalogSize(entry.dir),
      };
    });
  }

  private readCatalogSize(dir: string): { sizeBytes?: number } {
    const relative = dir.startsWith('extensions/')
      ? dir.slice('extensions/'.length)
      : dir;
    const root = join(this.options.extensionsRoot, relative);
    try {
      let total = 0;
      const walk = (current: string): void => {
        for (const entry of readdirSync(current, { withFileTypes: true })) {
          const target = join(current, entry.name);
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            walk(target);
          } else if (entry.isFile()) {
            total += statSync(target).size;
          }
        }
      };
      walk(root);
      return { sizeBytes: total };
    } catch {
      // @ignore-catch — 目录不可读时省略体积声明，不伪造数字
      return {};
    }
  }

  private readCatalogIntegrity(dir: string): {
    publisher?: string;
    signature?: 'present' | 'missing';
  } {
    const relative = dir.startsWith('extensions/')
      ? dir.slice('extensions/'.length)
      : dir;
    try {
      const raw = readFileSync(
        join(this.options.extensionsRoot, relative, 'workbench.manifest.json'),
        'utf8'
      );
      const parsed = JSON.parse(raw) as {
        integrity?: { publisher?: unknown; signature?: unknown };
      };
      const publisher =
        typeof parsed.integrity?.publisher === 'string'
          ? parsed.integrity.publisher
          : undefined;
      const signature =
        typeof parsed.integrity?.signature === 'string' &&
        parsed.integrity.signature.length > 0
          ? 'present'
          : 'missing';
      return {
        ...(publisher ? { publisher } : {}),
        signature,
      };
    } catch {
      // @ignore-catch — manifest 不可读时审核面板显示缺失，不阻断安装
      return { signature: 'missing' };
    }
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

  async updateOfficial(id: string): Promise<{
    ok: boolean;
    id?: string;
    errors?: string[];
    rollbackAvailable?: boolean;
  }> {
    const entry = getOfficialPackCatalog().find((item) => item.id === id);
    if (!entry) return { ok: false, errors: [`unknown official pack: ${id}`] };
    const dir = entry.dir.startsWith('extensions/')
      ? entry.dir.slice('extensions/'.length)
      : entry.dir;
    try {
      const raw = readFileSync(
        join(this.options.extensionsRoot, dir, 'workbench.manifest.json'),
        'utf8'
      );
      return await this.marketplace.update(JSON.parse(raw) as unknown);
    } catch (error) {
      return {
        ok: false,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }
  }

  async rollbackOfficial(
    id: string
  ): Promise<{ ok: boolean; errors?: string[] }> {
    return this.marketplace.rollback(id);
  }

  async inspectSource(source: string): Promise<ExtensionSourceInspection> {
    try {
      const parsed = parsePackSource(source);
      if (
        parsed.kind === 'github' &&
        process.env['LIRI_ALLOW_GITHUB_PACKS'] !== '1' &&
        process.env['LIRI_ALLOW_GITHUB_PACKS'] !== 'true'
      ) {
        return {
          ok: false,
          errors: [
            'github pack source disabled (set LIRI_ALLOW_GITHUB_PACKS=1 in development)',
          ],
        };
      }
      const files =
        parsed.kind === 'local'
          ? readPackDirectory(parsed.path)
          : await fetchGithubPackWithGit(parsed);
      const validated = validateLiriPackLayout(files, {
        requireSignature: false,
      });
      if (!validated.ok || !validated.manifest) {
        return { ok: false, errors: validated.errors };
      }
      const manifest = validated.manifest;
      const publisher =
        typeof manifest.integrity?.publisher === 'string'
          ? manifest.integrity.publisher
          : undefined;
      const signature =
        typeof manifest.integrity?.signature === 'string' &&
        manifest.integrity.signature.length > 0
          ? 'present'
          : 'missing';
      return {
        ok: true,
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        moduleId: manifest.moduleId,
        capabilities: [...(manifest.capabilities ?? [])],
        permissions: [...(manifest.permissions ?? [])],
        ...(publisher ? { publisher } : {}),
        signature,
        ...(validated.digest ? { digest: validated.digest } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }
  }

  async installFromSource(
    source: string
  ): Promise<{ ok: boolean; id?: string; errors?: string[] }> {
    try {
      const parsed = parsePackSource(source);
      if (
        parsed.kind === 'github' &&
        process.env['LIRI_ALLOW_GITHUB_PACKS'] !== '1' &&
        process.env['LIRI_ALLOW_GITHUB_PACKS'] !== 'true'
      ) {
        return {
          ok: false,
          errors: [
            'github pack source disabled (set LIRI_ALLOW_GITHUB_PACKS=1 in development)',
          ],
        };
      }
    } catch (error) {
      return {
        ok: false,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }
    return this.marketplace.installPackFromSource(source, {
      requireSignature: this.options.requireSignature ?? true,
      fetchGithubPack: (githubSource) => fetchGithubPackWithGit(githubSource),
    });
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

  getDiagnostics(): ReturnType<WorkbenchExtensionHost['getDiagnostics']> & {
    marketplaceAudit: ReturnType<ExtensionMarketplace['listAudit']>;
  } {
    return {
      ...this.host.getDiagnostics(),
      marketplaceAudit: this.marketplace.listAudit(),
    };
  }

  /** 读取官方扩展包内 `ui/` 静态资源（仅限已登记官方包，拒绝路径穿越/符号链接）。 */
  readUiAsset(
    id: string,
    assetPath: string
  ):
    | { ok: true; text: string; contentType: string }
    | { ok: false; errors: string[] } {
    const entry = getOfficialPackCatalog().find((item) => item.id === id);
    if (!entry) return { ok: false, errors: [`unknown official pack: ${id}`] };
    const clean = assetPath.replace(/^\/+/u, '');
    if (
      !clean ||
      clean.includes('\\') ||
      clean.includes('..') ||
      clean.includes('\0')
    ) {
      return { ok: false, errors: ['invalid UI asset path'] };
    }
    const dir = entry.dir.startsWith('extensions/')
      ? entry.dir.slice('extensions/'.length)
      : entry.dir;
    const uiRoot = resolve(this.options.extensionsRoot, dir, 'ui');
    const target = resolve(uiRoot, clean);
    if (!target.startsWith(uiRoot + sep)) {
      return { ok: false, errors: ['invalid UI asset path'] };
    }
    try {
      const stat = lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { ok: false, errors: ['invalid UI asset'] };
      }
    } catch {
      // @ignore-catch — 资源不存在返回 null 由路由层转 404
      return { ok: false, errors: ['UI asset not found'] };
    }
    const types: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
    };
    return {
      ok: true,
      text: readFileSync(target, 'utf8'),
      contentType:
        types[extname(target).toLowerCase()] ?? 'application/octet-stream',
    };
  }
}
