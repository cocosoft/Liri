/**
 * DSH 兼容运行时单例门面（service 层）：按需拉起嵌入的 DSH 运行时 + bridge，
 * 供入口层（工具/技能装配）与 HTTP 路由（Workbench 面板 URL）共享同一会话。
 *
 * 默认关闭：只有 `LIRI_DSH_COMPAT_ENABLED=true` 时才启动嵌入运行时。
 * 数据目录经 `@openliri/infra/environment` 解析；运行时/bridge 细节在 `@openliri/dsh-compat`。
 */

import {
  DshBridgeClient,
  DshBridgeSession,
  DshCompatError,
  DSH_DEFAULT_PROFILE_NAME,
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

export function isDshCompatEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env['LIRI_DSH_COMPAT_ENABLED'] === 'true';
}

export function resolveDshCompatPaths(
  env: NodeJS.ProcessEnv = process.env
): DshRuntimePaths {
  const profileName =
    env['LIRI_DSH_PROFILE']?.trim() || DSH_DEFAULT_PROFILE_NAME;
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
    const paths = resolveDshCompatPaths();
    await ensureProvisionedRuntime(paths, {
      autoProvision: process.env['LIRI_DSH_COMPAT_AUTO_PROVISION'] === 'true',
    });
    await ensureBridgeBundle(paths);
    const hardeningMode =
      process.env['LIRI_DSH_COMPAT_HARDENING']?.trim().toLowerCase() ?? '';
    const patches: string[] = [];
    if (hardeningMode !== 'false') {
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
      ...resolveExtraPatchPaths(process.env['LIRI_DSH_COMPAT_EXTRA_PATCHES'])
    );
    const extraEnv = options.env ?? {};
    const sessionEnv =
      Object.keys(extraEnv).length > 0
        ? { ...process.env, ...extraEnv }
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
