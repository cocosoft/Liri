/**
 * DSH 兼容运行时单例门面（service 层）：按需拉起嵌入的 DSH 运行时 + bridge，
 * 供入口层（工具/技能装配）与 HTTP 路由（Workbench 面板 URL）共享同一会话。
 *
 * 默认内建懒启动：`LIRI_DSH_COMPAT_ENABLED` 未设置时，首次打开面板才按需启动；
 * `=true` 为启动即装配；`=false` 显式关闭。
 * 数据目录经 `@openliri/infra/environment` 解析；运行时/bridge 细节在 `@openliri/dsh-compat`。
 */

import {
  DshBridgeClient,
  DshBridgeSession,
  DshCompatError,
  DshWebProxy,
  DSH_HARDENING_DISABLED_ROWS,
  DSH_STRICT_HARDENING_DISABLED_ROWS,
  ensureBridgeBundle,
  ensureHardeningPatch,
  ensureProvisionedRuntime,
  resolveDshRuntimePaths,
  resolveExtraPatchPaths,
  writeProviderPatchFile,
  type DshRuntimePaths,
} from '@openliri/dsh-compat';
import { resolveDataDir } from '@openliri/infra/environment';
import { configManager, getRuntimeConfig } from '@openliri/infra/config';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('runtime:dshCompat');

export interface DshCompatBridgeHandle {
  paths: DshRuntimePaths;
  session: DshBridgeSession;
  client: DshBridgeClient;
  proxy: DshWebProxy;
  panelUrl: string;
}

let bridgeHandle: DshCompatBridgeHandle | null = null;
let pendingBridge: Promise<DshCompatBridgeHandle> | null = null;
let lazyStarter: (() => Promise<void>) | null = null;
let lazyStartInFlight: Promise<void> | null = null;
let lastBridgeError: string | null = null;

export type DshCompatRuntimeState =
  | 'disabled'
  | 'idle'
  | 'starting'
  | 'ready'
  | 'error';

export interface DshCompatPanelStatus {
  enabled: boolean;
  state: DshCompatRuntimeState;
  url?: string;
  error?: { message: string };
  reason?: string;
}

/**
 * 默认（未设置）为内建懒启动模式：面板入口可用，首次打开面板时按需启动；
 * `LIRI_DSH_COMPAT_ENABLED=true` 为启动即装配；`false` 为显式关闭。
 */
export function isDshCompatEnabled(
  env: NodeJS.ProcessEnv = configManager.envSnapshot()
): boolean {
  return (
    getRuntimeConfig<string>('runtime.dshCompat.enabled', { env }) !==
    'disabled'
  );
}

export function isDshCompatEager(
  env: NodeJS.ProcessEnv = configManager.envSnapshot()
): boolean {
  return (
    getRuntimeConfig<string>('runtime.dshCompat.enabled', { env }) === 'eager'
  );
}

export function registerDshCompatLazyStarter(
  starter: () => Promise<void>
): void {
  lazyStarter = starter;
}

export function getDshCompatPanelStatus(
  env: NodeJS.ProcessEnv = configManager.envSnapshot()
): DshCompatPanelStatus {
  if (!isDshCompatEnabled(env)) {
    return {
      enabled: false,
      state: 'disabled',
      reason: 'DSH 兼容已通过 LIRI_DSH_COMPAT_ENABLED=false 关闭',
    };
  }
  if (bridgeHandle) {
    return { enabled: true, state: 'ready', url: bridgeHandle.panelUrl };
  }
  if (pendingBridge || lazyStartInFlight) {
    return { enabled: true, state: 'starting' };
  }
  if (lastBridgeError) {
    return {
      enabled: true,
      state: 'error',
      error: { message: lastBridgeError },
    };
  }
  return { enabled: true, state: 'idle' };
}

export function requestDshCompatStart(
  options: { retry?: boolean } = {}
): DshCompatPanelStatus {
  const current = getDshCompatPanelStatus();
  if (
    current.state !== 'idle' &&
    !(options.retry && current.state === 'error')
  ) {
    return current;
  }
  if (options.retry) lastBridgeError = null;
  if (!lazyStarter) {
    return { enabled: true, state: 'starting' };
  }
  const starter = lazyStarter;
  const run = (async () => {
    try {
      await starter();
    } catch (error) {
      lastBridgeError = error instanceof Error ? error.message : String(error);
    }
  })();
  lazyStartInFlight = run;
  void run.finally(() => {
    if (lazyStartInFlight === run) lazyStartInFlight = null;
  });
  return { enabled: true, state: 'starting' };
}

export function resolveDshCompatPaths(
  env: NodeJS.ProcessEnv = configManager.envSnapshot()
): DshRuntimePaths {
  const profileName = getRuntimeConfig<string>('runtime.dshCompat.profile', {
    env,
  });
  return resolveDshRuntimePaths({
    dataRoot: resolveDataDir(env),
    profileName,
  });
}

export interface EnsureDshCompatBridgeOptions {
  /** 额外注入嵌入 DSH 子进程的环境变量（如 Liri 已配置的模型 Provider API Key）。 */
  env?: Record<string, string>;
  /** 由 Liri 自定义 Provider 生成的 DSH `llm-pi-ai/provider` 覆盖层 YAML（空则忽略）。 */
  providerPatch?: string;
  /** 覆盖自动预置行为；未指定时仅 `LIRI_DSH_COMPAT_AUTO_PROVISION=true` 才自动预置。 */
  autoProvision?: boolean;
}

export async function ensureDshCompatBridge(
  options: EnsureDshCompatBridgeOptions = {}
): Promise<DshCompatBridgeHandle> {
  if (!isDshCompatEnabled()) {
    throw new DshCompatError('DISABLED', 'DSH 兼容未启用');
  }
  if (bridgeHandle) return bridgeHandle;
  if (pendingBridge) return pendingBridge;
  const task = (async (): Promise<DshCompatBridgeHandle> => {
    lastBridgeError = null;
    const paths = resolveDshCompatPaths();
    const shouldAutoProvision =
      options.autoProvision ??
      getRuntimeConfig<boolean>('runtime.dshCompat.autoProvision');
    await ensureProvisionedRuntime(paths, {
      autoProvision: shouldAutoProvision,
    });
    await ensureBridgeBundle(paths);
    const hardeningMode = getRuntimeConfig<string>(
      'runtime.dshCompat.hardening'
    );
    const patches: string[] = [];
    if (hardeningMode !== 'disabled') {
      const rows =
        hardeningMode === 'strict'
          ? DSH_STRICT_HARDENING_DISABLED_ROWS
          : DSH_HARDENING_DISABLED_ROWS;
      patches.push(ensureHardeningPatch(paths, rows));
    }
    if (options.providerPatch && options.providerPatch.trim()) {
      patches.push(writeProviderPatchFile(paths, options.providerPatch));
    }
    patches.push(
      ...resolveExtraPatchPaths(
        getRuntimeConfig<string>('runtime.dshCompat.extraPatches') || undefined
      )
    );
    const extraEnv = options.env ?? {};
    const sessionEnv =
      Object.keys(extraEnv).length > 0
        ? { ...configManager.envSnapshot(), ...extraEnv }
        : undefined;
    const session = new DshBridgeSession({
      paths,
      ...(patches.length > 0 ? { patches } : {}),
      ...(sessionEnv ? { env: sessionEnv } : {}),
    });
    let proxy: DshWebProxy | null = null;
    try {
      const client = await session.start();
      const connectInfo = session.getConnectInfo();
      if (!connectInfo) {
        throw new DshCompatError('BRIDGE_FAILED', 'DSH 面板会话未就绪');
      }
      proxy = new DshWebProxy({
        baseUrl: connectInfo.baseUrl,
        token: connectInfo.token,
      });
      const address = await proxy.start();
      const handle: DshCompatBridgeHandle = {
        paths,
        session,
        client,
        proxy,
        panelUrl: address.url,
      };
      bridgeHandle = handle;
      logger.info('DSH 兼容运行时已启动', {
        profileName: paths.profileName,
        dataRoot: paths.dataRoot,
      });
      return handle;
    } catch (error) {
      if (proxy) await proxy.stop().catch(() => undefined);
      await session.stop().catch(() => undefined);
      throw error;
    }
  })();
  pendingBridge = task;
  try {
    return await task;
  } catch (error) {
    lastBridgeError = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    if (pendingBridge === task) pendingBridge = null;
  }
}

/** 返回本地回环代理的面板 URL（不含 runtime token），未启动时为 null。 */
export function getDshCompatPanelUrl(): string | null {
  return bridgeHandle?.panelUrl ?? null;
}

export function getDshCompatBridgeHandle(): DshCompatBridgeHandle | null {
  return bridgeHandle;
}

export async function stopDshCompatBridge(): Promise<void> {
  const handle = bridgeHandle;
  bridgeHandle = null;
  pendingBridge = null;
  lazyStartInFlight = null;
  lastBridgeError = null;
  if (!handle) return;
  try {
    await handle.proxy.stop();
    await handle.session.stop();
  } finally {
    logger.info('DSH 兼容运行时已停止', {
      profileName: handle.paths.profileName,
    });
  }
}
