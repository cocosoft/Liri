/** DSH bridge 会话：确保 bridge bundle 装入隔离 profile、带令牌启动并等待端点就绪。 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DshBridgeClient } from './bridgeClient';
import type { DshCliOptions } from './dshCli';
import { DshCompatError } from './errors';
import {
  addBundle,
  ensureProfile,
  setBundleSelected,
  type DshProfileManifest,
} from './profileManager';
import type { DshRuntimePaths } from './runtimePaths';
import {
  DshRuntimeSupervisor,
  type DshRuntimeConnectInfo,
  type DshRuntimeLogEntry,
  type DshRuntimeSupervisorOptions,
} from './runtimeSupervisor';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

export const DSH_BRIDGE_PACKAGE_NAME = '@openliri/dsh-bridge';

export function resolveBundledBridgeDir(): string {
  return fileURLToPath(new URL('../../dsh-bridge', import.meta.url));
}

export interface EnsureBridgeBundleOptions extends DshCliOptions {
  bundleDir?: string;
  specifier?: string;
}

export async function ensureBridgeBundle(
  paths: DshRuntimePaths,
  options: EnsureBridgeBundleOptions = {}
): Promise<DshProfileManifest> {
  const manifest = await ensureProfile(paths, options);
  if (manifest.dependencies[DSH_BRIDGE_PACKAGE_NAME]) {
    if (manifest.bundles.includes(DSH_BRIDGE_PACKAGE_NAME)) return manifest;
    return setBundleSelected(paths, DSH_BRIDGE_PACKAGE_NAME, true);
  }
  const specifier =
    options.specifier ?? options.bundleDir ?? resolveBundledBridgeDir();
  const added = await addBundle(paths, specifier, options);
  if (added.manifest.bundles.includes(DSH_BRIDGE_PACKAGE_NAME)) {
    return added.manifest;
  }
  return setBundleSelected(paths, DSH_BRIDGE_PACKAGE_NAME, true);
}

export interface DshBridgeSessionOptions {
  paths: DshRuntimePaths;
  workspaceRoot?: string;
  host?: string;
  port?: number;
  patches?: string[];
  startupTimeoutMs?: number;
  stopTimeoutMs?: number;
  bridgeInfoTimeoutMs?: number;
  env?: Record<string, string | undefined>;
  token?: string;
  onLog?: (entry: DshRuntimeLogEntry) => void;
}

interface BridgeInfo {
  url: string;
  pid?: number;
}

export class DshBridgeSession {
  private readonly paths: DshRuntimePaths;
  private readonly options: DshBridgeSessionOptions;
  private readonly token: string;
  private readonly infoFile: string;
  private supervisor: DshRuntimeSupervisor | null = null;
  private client: DshBridgeClient | null = null;
  private connectInfo: DshRuntimeConnectInfo | null = null;

  constructor(options: DshBridgeSessionOptions) {
    this.paths = options.paths;
    this.options = options;
    this.token = options.token ?? randomBytes(24).toString('hex');
    this.infoFile = join(
      this.paths.dataRoot,
      'dsh-bridge',
      `bridge-${process.pid}-${randomBytes(4).toString('hex')}.json`
    );
  }

  async start(): Promise<DshBridgeClient> {
    if (this.client) return this.client;
    mkdirSync(dirname(this.infoFile), { recursive: true });
    rmSync(this.infoFile, { force: true });
    const env: Record<string, string | undefined> = {
      ...(this.options.env ?? readUtilEnvSnapshot()),
      LIRI_DSH_BRIDGE_TOKEN: this.token,
      LIRI_DSH_BRIDGE_INFO_FILE: this.infoFile,
    };
    const supervisorOptions: DshRuntimeSupervisorOptions = {
      paths: this.paths,
      env,
      ...(this.options.workspaceRoot !== undefined
        ? { workspaceRoot: this.options.workspaceRoot }
        : {}),
      ...(this.options.host !== undefined ? { host: this.options.host } : {}),
      ...(this.options.port !== undefined ? { port: this.options.port } : {}),
      ...(this.options.patches ? { patches: [...this.options.patches] } : {}),
      ...(this.options.startupTimeoutMs !== undefined
        ? { startupTimeoutMs: this.options.startupTimeoutMs }
        : {}),
      ...(this.options.stopTimeoutMs !== undefined
        ? { stopTimeoutMs: this.options.stopTimeoutMs }
        : {}),
      ...(this.options.onLog ? { onLog: this.options.onLog } : {}),
    };
    const supervisor = new DshRuntimeSupervisor(supervisorOptions);
    this.supervisor = supervisor;
    try {
      const connectInfo = await supervisor.start();
      this.connectInfo = connectInfo;
      const info = await this.waitForBridgeInfo();
      this.client = new DshBridgeClient({
        baseUrl: info.url,
        token: this.token,
      });
      return this.client;
    } catch (error) {
      this.supervisor = null;
      this.connectInfo = null;
      await supervisor.stop().catch(() => undefined);
      rmSync(this.infoFile, { force: true });
      throw error;
    }
  }

  private async waitForBridgeInfo(): Promise<BridgeInfo> {
    const timeoutMs = this.options.bridgeInfoTimeoutMs ?? 15000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(this.infoFile)) {
        try {
          const parsed = JSON.parse(
            readFileSync(this.infoFile, 'utf8')
          ) as BridgeInfo;
          if (typeof parsed.url === 'string' && parsed.url.length > 0) {
            return parsed;
          }
        } catch {
          // 文件写入中，重试
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new DshCompatError('BRIDGE_FAILED', 'DSH bridge 未在超时内就绪');
  }

  getClient(): DshBridgeClient | null {
    return this.client;
  }

  getSupervisor(): DshRuntimeSupervisor | null {
    return this.supervisor;
  }

  getConnectInfo(): DshRuntimeConnectInfo | null {
    return this.connectInfo ? { ...this.connectInfo } : null;
  }

  async stop(): Promise<void> {
    const supervisor = this.supervisor;
    this.supervisor = null;
    this.client = null;
    this.connectInfo = null;
    try {
      if (supervisor) await supervisor.stop();
    } finally {
      rmSync(this.infoFile, { force: true });
    }
  }
}
