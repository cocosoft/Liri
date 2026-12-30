/**
 * T8：WorkbenchExtensionHost — 扩展 manifest 生命周期管理（install/enable/load/unload），
 * capability grant fail-closed，MCP/技能/导航通过钩子协调，全链路审计。
 *
 * 第三方扩展默认不可信：未声明/未授权的 capability/permission 不得 enable/load；
 * 卸载时调用钩子清理 MCP 子进程/技能/导航/路由（失败不阻塞其他清理）。
 */

import {
  validateWorkbenchExtensionManifest,
  type WorkbenchExtensionManifest,
} from '@openliri/workbench-sdk';

export type WorkbenchExtensionState =
  | 'installed'
  | 'enabled'
  | 'loaded'
  | 'unloaded';

export interface WorkbenchExtensionRecord {
  manifest: WorkbenchExtensionManifest;
  state: WorkbenchExtensionState;
  grants: ReadonlySet<string>;
  installedAt: number;
}

export interface WorkbenchExtensionAuditEvent {
  action:
    | 'install'
    | 'reject'
    | 'grant'
    | 'enable'
    | 'load'
    | 'unload';
  extensionId: string;
  at: number;
  detail?: string;
}

export interface WorkbenchExtensionHostHooks {
  onLoad?: (manifest: WorkbenchExtensionManifest) => void | Promise<void>;
  onUnload?: (manifest: WorkbenchExtensionManifest) => void | Promise<void>;
}

export class WorkbenchExtensionHost {
  private readonly records = new Map<string, WorkbenchExtensionRecord>();
  private readonly loaded = new Map<string, WorkbenchExtensionManifest>();
  readonly audit: WorkbenchExtensionAuditEvent[] = [];

  constructor(private readonly hooks: WorkbenchExtensionHostHooks = {}) {}

  private auditEvent(
    action: WorkbenchExtensionAuditEvent['action'],
    extensionId: string,
    detail?: string
  ): void {
    this.audit.push({
      action,
      extensionId,
      at: Date.now(),
      ...(detail ? { detail } : {}),
    });
  }

  install(raw: unknown): {
    ok: boolean;
    id?: string;
    errors?: string[];
  } {
    const validated = validateWorkbenchExtensionManifest(raw);
    if (!validated.ok || !validated.manifest) {
      const id =
        raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string'
          ? (raw as { id: string }).id
          : '<unknown>';
      this.auditEvent('reject', id, validated.errors.join('; '));
      return { ok: false, id, errors: validated.errors };
    }
    const manifest = validated.manifest;
    if (this.records.has(manifest.id)) {
      const errors = [`extension already installed: ${manifest.id}`];
      this.auditEvent('reject', manifest.id, errors[0]);
      return { ok: false, id: manifest.id, errors };
    }
    this.records.set(manifest.id, {
      manifest,
      state: 'installed',
      grants: new Set(),
      installedAt: Date.now(),
    });
    this.auditEvent('install', manifest.id);
    return { ok: true, id: manifest.id };
  }

  /**
   * 显式授予 capability/permission（fail-closed：只能授予 manifest 已声明项）。
   */
  grant(
    id: string,
    grants: readonly string[]
  ): { ok: boolean; errors?: string[] } {
    const record = this.records.get(id);
    if (!record) return { ok: false, errors: [`extension not installed: ${id}`] };
    const declared = new Set([
      ...(record.manifest.capabilities ?? []),
      ...(record.manifest.permissions ?? []),
    ]);
    const invalid = grants.filter((g) => !declared.has(g));
    if (invalid.length > 0) {
      const errors = [`undeclared grant(s): ${invalid.join(', ')}`];
      this.auditEvent('reject', id, errors[0]);
      return { ok: false, errors };
    }
    const next = new Set(record.grants);
    for (const grant of grants) next.add(grant);
    record.grants = next;
    this.auditEvent('grant', id, grants.join(','));
    return { ok: true };
  }

  private missingGrants(record: WorkbenchExtensionRecord): string[] {
    return [
      ...(record.manifest.capabilities ?? []),
      ...(record.manifest.permissions ?? []),
    ].filter((grant) => !record.grants.has(grant));
  }

  enable(id: string): { ok: boolean; errors?: string[] } {
    const record = this.records.get(id);
    if (!record) return { ok: false, errors: [`extension not installed: ${id}`] };
    if (record.state === 'loaded' || record.state === 'enabled') {
      return { ok: true };
    }
    const missing = this.missingGrants(record);
    if (missing.length > 0) {
      const errors = [`missing grants (fail-closed): ${missing.join(', ')}`];
      this.auditEvent('reject', id, errors[0]);
      return { ok: false, errors };
    }
    record.state = 'enabled';
    this.auditEvent('enable', id);
    return { ok: true };
  }

  async load(id: string): Promise<{ ok: boolean; errors?: string[] }> {
    const record = this.records.get(id);
    if (!record) return { ok: false, errors: [`extension not installed: ${id}`] };
    if (record.state === 'loaded') return { ok: true };
    if (record.state !== 'enabled') {
      return { ok: false, errors: [`extension not enabled: ${id}`] };
    }
    try {
      await this.hooks.onLoad?.(record.manifest);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.auditEvent('reject', id, `load failed: ${detail}`);
      return { ok: false, errors: [`load failed: ${detail}`] };
    }
    record.state = 'loaded';
    this.loaded.set(id, record.manifest);
    this.auditEvent('load', id);
    return { ok: true };
  }

  async unload(id: string): Promise<boolean> {
    const record = this.records.get(id);
    if (!record) return false;
    if (record.state === 'loaded') {
      try {
        await this.hooks.onUnload?.(record.manifest);
      } catch (error) {
        this.auditEvent(
          'unload',
          id,
          `cleanup partially failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    this.loaded.delete(id);
    this.records.delete(id);
    this.auditEvent('unload', id);
    return true;
  }

  getState(id: string): WorkbenchExtensionState | undefined {
    return this.records.get(id)?.state;
  }

  list(): WorkbenchExtensionRecord[] {
    return [...this.records.values()];
  }

  listLoaded(): WorkbenchExtensionManifest[] {
    return [...this.loaded.values()];
  }
}

export const workbenchExtensionHost = new WorkbenchExtensionHost();
