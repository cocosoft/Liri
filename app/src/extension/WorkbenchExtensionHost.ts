/**
 * T8/T9：WorkbenchExtensionHost — 扩展 manifest 生命周期管理（install/enable/load/unload），
 * capability grant fail-closed，MCP/技能/导航通过钩子协调，全链路审计。
 *
 * 第三方扩展默认不可信：未声明/未授权的 capability/permission 不得 enable/load；
 * 能力声明变更（update）清除旧授权并要求重新批准；卸载时调用钩子清理 MCP 子进程/
 * 技能/导航/路由（失败不阻塞其他清理）。
 */

import {
  canonicalizeWorkbenchManifestForSignature,
  validateWorkbenchExtensionManifest,
  type WorkbenchExtensionManifest,
} from '@openliri/workbench-sdk';
import type { MCPServerConfig } from '@openliri/mcp/types';
import type { WorkbenchExtensionMcpCoordinator } from './WorkbenchExtensionMcp';
import { StateMachine } from '@openliri/infra/state/engine/StateMachine';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';

export type WorkbenchExtensionState =
  | 'installed'
  | 'enabled'
  | 'loaded'
  | 'unloaded';

/** Workbench 扩展状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const WORKBENCH_EXTENSION_TRANSITIONS: Record<
  WorkbenchExtensionState,
  WorkbenchExtensionState[]
> = {
  installed: ['enabled', 'unloaded'],
  enabled: ['loaded', 'installed', 'unloaded'],
  loaded: ['installed', 'enabled', 'unloaded'],
  unloaded: ['installed', 'enabled', 'loaded'],
};

let workbenchExtensionHostSeq = 0;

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
    | 'disable'
    | 'load'
    | 'unload'
    | 'update'
    | 'reapprove';
  extensionId: string;
  at: number;
  detail?: string;
}

export interface WorkbenchExtensionHostHooks {
  onLoad?: (manifest: WorkbenchExtensionManifest) => void | Promise<void>;
  onUnload?: (manifest: WorkbenchExtensionManifest) => void | Promise<void>;
}

export interface WorkbenchExtensionHostOptions {
  /** 生产市场要求 integrity.signature/publisher */
  requireSignature?: boolean;
  /** 本地开发显式允许未签名扩展 */
  allowUnsignedDevelopment?: boolean;
  /** 可注入签名验证（规范 JSON 字节） */
  verifySignature?: (
    manifest: WorkbenchExtensionManifest,
    canonical: string
  ) => boolean;
  /** 可选 MCP 生命周期协调（manifest.mcp.servers） */
  mcp?: {
    coordinator: WorkbenchExtensionMcpCoordinator;
    configs: (
      manifest: WorkbenchExtensionManifest
    ) => Readonly<Record<string, MCPServerConfig>>;
  };
}

export class WorkbenchExtensionHost {
  private readonly records = new Map<string, WorkbenchExtensionRecord>();
  private readonly machines = new Map<
    string,
    StateMachine<WorkbenchExtensionState>
  >();
  private readonly loaded = new Map<string, WorkbenchExtensionManifest>();
  private readonly registryPrefix: string;
  readonly audit: WorkbenchExtensionAuditEvent[] = [];

  constructor(
    private readonly hooks: WorkbenchExtensionHostHooks = {},
    private readonly options: WorkbenchExtensionHostOptions = {}
  ) {
    this.registryPrefix = `workbenchExtension:${++workbenchExtensionHostSeq}`;
  }

  /** 获取扩展状态机实例（R09-002：注册到 StateMachineRegistry） */
  getStateMachine(id: string): StateMachine<WorkbenchExtensionState> {
    const record = this.records.get(id);
    let machine = this.machines.get(id);
    if (!machine) {
      machine = new StateMachine<WorkbenchExtensionState>({
        initialState: record?.state ?? 'unloaded',
        rules: WORKBENCH_EXTENSION_TRANSITIONS,
        contextId: `${this.registryPrefix}:${id}`,
      });
      this.machines.set(id, machine);
    }
    const registry = StateMachineRegistry.getInstance();
    const registryId = `${this.registryPrefix}:${id}`;
    if (
      registry.find(registryId) !== (machine as unknown as StateMachine<string>)
    ) {
      registry.register(
        registryId,
        machine as unknown as StateMachine<string>
      );
    }
    return machine;
  }

  private transitionExtension(
    id: string,
    record: WorkbenchExtensionRecord,
    to: WorkbenchExtensionState,
    reason: string
  ): void {
    const machine = this.getStateMachine(id);
    machine.transition(to, reason);
    record.state = machine.getState();
  }

  private dropExtensionMachine(id: string): void {
    this.machines.delete(id);
    StateMachineRegistry.getInstance().unregister(
      `${this.registryPrefix}:${id}`
    );
  }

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

  private verifyIntegrity(manifest: WorkbenchExtensionManifest): string | null {
    const canonical = canonicalizeWorkbenchManifestForSignature(manifest);
    if (this.options.verifySignature) {
      return this.options.verifySignature(manifest, canonical)
        ? null
        : 'integrity signature verification failed';
    }
    const hasSignature = Boolean(
      manifest.integrity?.signature && manifest.integrity?.publisher
    );
    if (
      (this.options.requireSignature ?? false) &&
      !hasSignature &&
      !(this.options.allowUnsignedDevelopment ?? false)
    ) {
      return 'integrity.signature and integrity.publisher are required';
    }
    return null;
  }

  private declaredGrants(manifest: WorkbenchExtensionManifest): Set<string> {
    return new Set([
      ...(manifest.capabilities ?? []),
      ...(manifest.permissions ?? []),
    ]);
  }

  install(raw: unknown): {
    ok: boolean;
    id?: string;
    errors?: string[];
  } {
    const validated = validateWorkbenchExtensionManifest(raw);
    if (!validated.ok || !validated.manifest) {
      const id =
        raw &&
        typeof raw === 'object' &&
        typeof (raw as { id?: unknown }).id === 'string'
          ? (raw as { id: string }).id
          : '<unknown>';
      this.auditEvent('reject', id, validated.errors.join('; '));
      return { ok: false, id, errors: validated.errors };
    }
    const manifest = validated.manifest;
    const integrityError = this.verifyIntegrity(manifest);
    if (integrityError) {
      this.auditEvent('reject', manifest.id, integrityError);
      return { ok: false, id: manifest.id, errors: [integrityError] };
    }
    if (this.records.has(manifest.id)) {
      const errors = [`extension already installed: ${manifest.id}`];
      this.auditEvent('reject', manifest.id, errors[0]);
      return { ok: false, id: manifest.id, errors };
    }
    const record: WorkbenchExtensionRecord = {
      manifest,
      state: 'installed',
      grants: new Set(),
      installedAt: Date.now(),
    };
    this.records.set(manifest.id, record);
    this.getStateMachine(manifest.id);
    this.auditEvent('install', manifest.id);
    return { ok: true, id: manifest.id };
  }

  /**
   * 更新已安装扩展：能力/权限声明变更必须重新批准（清空 grants）。
   */
  async update(raw: unknown): Promise<{
    ok: boolean;
    id?: string;
    errors?: string[];
    reapprovalRequired?: boolean;
  }> {
    const validated = validateWorkbenchExtensionManifest(raw);
    if (!validated.ok || !validated.manifest) {
      const id =
        raw &&
        typeof raw === 'object' &&
        typeof (raw as { id?: unknown }).id === 'string'
          ? (raw as { id: string }).id
          : '<unknown>';
      this.auditEvent('reject', id, validated.errors.join('; '));
      return { ok: false, id, errors: validated.errors };
    }
    const manifest = validated.manifest;
    const existing = this.records.get(manifest.id);
    if (!existing) {
      return this.install(manifest);
    }
    const integrityError = this.verifyIntegrity(manifest);
    if (integrityError) {
      this.auditEvent('reject', manifest.id, integrityError);
      return { ok: false, id: manifest.id, errors: [integrityError] };
    }
    const oldDeclared = this.declaredGrants(existing.manifest);
    const newDeclared = this.declaredGrants(manifest);
    const changed =
      oldDeclared.size !== newDeclared.size ||
      [...oldDeclared].some((grant) => !newDeclared.has(grant));
    if (existing.state === 'loaded') {
      try {
        await this.hooks.onUnload?.(existing.manifest);
      } catch {
        // @ignore-catch — 更新时旧版本清理失败已写审计，继续替换不阻断
        // 更新时旧版本清理失败仍继续替换，但记录审计
        this.auditEvent('update', manifest.id, 'old cleanup partially failed');
      }
      this.options.mcp?.coordinator.unregister(manifest.id);
      this.loaded.delete(manifest.id);
    }
    const updatedRecord: WorkbenchExtensionRecord = {
      manifest,
      state: existing.state,
      // 能力声明变更 ⇒ 原授权作废，需重新批准
      grants: changed ? new Set() : existing.grants,
      installedAt: existing.installedAt,
    };
    this.transitionExtension(manifest.id, updatedRecord, 'installed', 'update');
    this.records.set(manifest.id, updatedRecord);
    this.auditEvent(
      'update',
      manifest.id,
      `v${existing.manifest.version} -> v${manifest.version}`
    );
    if (changed) {
      this.auditEvent(
        'reapprove',
        manifest.id,
        'capability/permission set changed'
      );
    }
    return {
      ok: true,
      id: manifest.id,
      ...(changed ? { reapprovalRequired: true } : {}),
    };
  }

  /**
   * 显式授予 capability/permission（fail-closed：只能授予 manifest 已声明项）。
   */
  grant(
    id: string,
    grants: readonly string[]
  ): { ok: boolean; errors?: string[] } {
    const record = this.records.get(id);
    if (!record)
      return { ok: false, errors: [`extension not installed: ${id}`] };
    const declared = this.declaredGrants(record.manifest);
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
    return [...this.declaredGrants(record.manifest)].filter(
      (grant) => !record.grants.has(grant)
    );
  }

  enable(id: string): { ok: boolean; errors?: string[] } {
    const record = this.records.get(id);
    if (!record)
      return { ok: false, errors: [`extension not installed: ${id}`] };
    if (record.state === 'loaded' || record.state === 'enabled') {
      return { ok: true };
    }
    const missing = this.missingGrants(record);
    if (missing.length > 0) {
      const errors = [`missing grants (fail-closed): ${missing.join(', ')}`];
      this.auditEvent('reject', id, errors[0]);
      return { ok: false, errors };
    }
    this.transitionExtension(id, record, 'enabled', 'enable');
    this.auditEvent('enable', id);
    return { ok: true };
  }

  /** 禁用（保留安装记录与授权，下次可再次 enable）：loaded 时先执行卸载钩子/清理 MCP。 */
  async disable(id: string): Promise<{ ok: boolean; errors?: string[] }> {
    const record = this.records.get(id);
    if (!record) {
      return { ok: false, errors: [`extension not installed: ${id}`] };
    }
    if (record.state !== 'enabled' && record.state !== 'loaded') {
      return { ok: true };
    }
    if (record.state === 'loaded') {
      try {
        await this.hooks.onUnload?.(record.manifest);
      } catch (error) {
        // @ignore-catch — 禁用时清理失败已写审计，继续完成 MCP/状态清理
        this.auditEvent(
          'disable',
          id,
          `cleanup partially failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      this.options.mcp?.coordinator.unregister(id);
      this.loaded.delete(id);
    }
    this.transitionExtension(id, record, 'installed', 'disable');
    this.auditEvent('disable', id);
    return { ok: true };
  }

  async load(id: string): Promise<{ ok: boolean; errors?: string[] }> {
    const record = this.records.get(id);
    if (!record)
      return { ok: false, errors: [`extension not installed: ${id}`] };
    if (record.state === 'loaded') return { ok: true };
    if (record.state !== 'enabled') {
      return { ok: false, errors: [`extension not enabled: ${id}`] };
    }
    const manifest = record.manifest;
    const mcpServers = manifest.mcp?.servers ?? [];
    if (this.options.mcp && mcpServers.length > 0) {
      const registration = this.options.mcp.coordinator.register(
        id,
        mcpServers,
        this.options.mcp.configs(manifest)
      );
      if (!registration.ok) {
        const errors = registration.errors ?? ['MCP registration failed'];
        this.auditEvent('reject', id, errors.join('; '));
        return { ok: false, errors };
      }
    }
    try {
      await this.hooks.onLoad?.(manifest);
    } catch (error) {
      // @ignore-catch — load 钩子异常已回滚 MCP 注册并结构化返回/写审计
      this.options.mcp?.coordinator.unregister(id);
      const detail = error instanceof Error ? error.message : String(error);
      this.auditEvent('reject', id, `load failed: ${detail}`);
      return { ok: false, errors: [`load failed: ${detail}`] };
    }
    this.transitionExtension(id, record, 'loaded', 'load');
    this.loaded.set(id, manifest);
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
        // @ignore-catch — 卸载清理失败已写审计，继续清理 MCP/状态不阻塞
        this.auditEvent(
          'unload',
          id,
          `cleanup partially failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      this.options.mcp?.coordinator.unregister(id);
    }
    this.loaded.delete(id);
    this.transitionExtension(id, record, 'unloaded', 'unload');
    this.records.delete(id);
    this.dropExtensionMachine(id);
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

  /** 诊断快照：扩展状态/授权/MCP 声明 + 审计计数（脱敏，不含凭据/密钥）。 */
  getDiagnostics(): {
    extensionCount: number;
    loaded: string[];
    auditEvents: number;
    extensions: Array<{
      id: string;
      version: string;
      state: WorkbenchExtensionState;
      grants: string[];
      capabilities: string[];
      permissions: string[];
      mcpServers: string[];
    }>;
  } {
    const extensions = [...this.records.values()].map((record) => ({
      id: record.manifest.id,
      version: record.manifest.version,
      state: record.state,
      grants: [...record.grants].sort(),
      capabilities: [...(record.manifest.capabilities ?? [])].sort(),
      permissions: [...(record.manifest.permissions ?? [])].sort(),
      mcpServers: [...(record.manifest.mcp?.servers ?? [])].sort(),
    }));
    return {
      extensionCount: extensions.length,
      loaded: [...this.loaded.keys()].sort(),
      auditEvents: this.audit.length,
      extensions,
    };
  }
}

export const workbenchExtensionHost = new WorkbenchExtensionHost();
