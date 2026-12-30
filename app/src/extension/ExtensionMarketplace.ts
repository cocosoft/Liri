/**
 * T9：扩展市场安装/审核/版本与回滚审计。
 *
 * - 生产市场要求 manifest 带完整性签名（integrity.signature/publisher）；
 * - 更新保留上一版本 manifest，可 rollback；
 * - 所有审核/安装/更新/回滚写 audit。
 */

import {
  validateWorkbenchExtensionManifest,
  type WorkbenchExtensionManifest,
} from '@openliri/workbench-sdk';
import {
  validateLiriPackLayout,
  type LiriPackFileContent,
} from '@openliri/workbench-pack';
import { readPackDirectory } from './PackDirectoryLoader';
import { WorkbenchExtensionHost } from './WorkbenchExtensionHost';

export interface ExtensionMarketplaceAuditEvent {
  action: 'review' | 'install' | 'update' | 'rollback' | 'reject';
  extensionId: string;
  version?: string;
  detail?: string;
  at: number;
}

export interface ExtensionMarketplaceOptions {
  requireSignature?: boolean;
}

export class ExtensionMarketplace {
  private readonly audit: ExtensionMarketplaceAuditEvent[] = [];
  private readonly previousManifests = new Map<
    string,
    WorkbenchExtensionManifest
  >();

  constructor(
    private readonly host: WorkbenchExtensionHost,
    private readonly options: ExtensionMarketplaceOptions = {}
  ) {}

  private record(
    action: ExtensionMarketplaceAuditEvent['action'],
    extensionId: string,
    version?: string,
    detail?: string
  ): void {
    this.audit.push({
      action,
      extensionId,
      ...(version ? { version } : {}),
      ...(detail ? { detail } : {}),
      at: Date.now(),
    });
  }

  review(raw: unknown): {
    approved: boolean;
    manifest?: WorkbenchExtensionManifest;
    errors: string[];
  } {
    const validated = validateWorkbenchExtensionManifest(raw);
    if (!validated.ok || !validated.manifest) {
      this.record(
        'reject',
        '<unknown>',
        undefined,
        validated.errors.join('; ')
      );
      return { approved: false, errors: validated.errors };
    }
    const manifest = validated.manifest;
    const requireSignature = this.options.requireSignature ?? true;
    if (
      requireSignature &&
      (!manifest.integrity?.signature || !manifest.integrity?.publisher)
    ) {
      const errors = [
        'production marketplace requires integrity.signature and integrity.publisher',
      ];
      this.record('reject', manifest.id, manifest.version, errors[0]);
      return { approved: false, manifest, errors };
    }
    this.record('review', manifest.id, manifest.version);
    return { approved: true, manifest, errors: [] };
  }

  installPack(
    files: Record<string, LiriPackFileContent>,
    options: { requireSignature?: boolean } = {}
  ): { ok: boolean; id?: string; errors?: string[] } {
    const validated = validateLiriPackLayout(files, {
      requireSignature:
        options.requireSignature ?? this.options.requireSignature ?? true,
    });
    if (!validated.ok || !validated.manifest) {
      const rawId = validated.manifest?.id ?? '<unknown>';
      this.record(
        'reject',
        rawId,
        validated.manifest?.version,
        validated.errors.join('; ')
      );
      return {
        ok: false,
        ...(validated.manifest?.id ? { id: validated.manifest.id } : {}),
        errors: validated.errors,
      };
    }
    this.record(
      'review',
      validated.manifest.id,
      validated.manifest.version,
      `pack ${validated.digest ?? ''}`.trim()
    );
    return this.install(validated.manifest);
  }

  installPackFromDirectory(
    dir: string,
    options: { requireSignature?: boolean } = {}
  ): { ok: boolean; id?: string; errors?: string[] } {
    try {
      return this.installPack(readPackDirectory(dir), options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.record('reject', '<unknown>', undefined, message);
      return { ok: false, errors: [message] };
    }
  }

  install(raw: unknown): { ok: boolean; id?: string; errors?: string[] } {
    const reviewed = this.review(raw);
    if (!reviewed.approved || !reviewed.manifest) {
      return { ok: false, errors: reviewed.errors };
    }
    const result = this.host.install(reviewed.manifest);
    if (!result.ok) {
      this.record(
        'reject',
        reviewed.manifest.id,
        reviewed.manifest.version,
        result.errors?.join('; ')
      );
      return { ok: false, id: result.id, errors: result.errors };
    }
    this.record('install', reviewed.manifest.id, reviewed.manifest.version);
    return result;
  }

  async update(raw: unknown): Promise<{
    ok: boolean;
    id?: string;
    errors?: string[];
    rollbackAvailable?: boolean;
  }> {
    const reviewed = this.review(raw);
    if (!reviewed.approved || !reviewed.manifest) {
      return { ok: false, errors: reviewed.errors };
    }
    const manifest = reviewed.manifest;
    const current = this.host
      .list()
      .find((record) => record.manifest.id === manifest.id)?.manifest;
    if (current) {
      if (current.version === manifest.version) {
        return { ok: true, id: manifest.id, rollbackAvailable: false };
      }
      await this.host.unload(manifest.id);
      const installed = this.host.install(manifest);
      if (!installed.ok) {
        // 回滚旧版本
        this.host.install(current);
        return {
          ok: false,
          id: manifest.id,
          errors: installed.errors,
          rollbackAvailable: false,
        };
      }
      this.previousManifests.set(manifest.id, current);
      this.record(
        'update',
        manifest.id,
        manifest.version,
        `from ${current.version}`
      );
      return { ok: true, id: manifest.id, rollbackAvailable: true };
    }
    const installed = this.host.install(manifest);
    if (installed.ok) {
      this.record('install', manifest.id, manifest.version);
    }
    return installed;
  }

  async rollback(id: string): Promise<{ ok: boolean; errors?: string[] }> {
    const previous = this.previousManifests.get(id);
    if (!previous) {
      const errors = [`no previous version recorded for ${id}`];
      this.record('reject', id, undefined, errors[0]);
      return { ok: false, errors };
    }
    await this.host.unload(id);
    const installed = this.host.install(previous);
    if (!installed.ok) return { ok: false, errors: installed.errors };
    this.previousManifests.delete(id);
    this.record('rollback', id, previous.version);
    return { ok: true };
  }

  listAudit(): ExtensionMarketplaceAuditEvent[] {
    return [...this.audit];
  }
}
