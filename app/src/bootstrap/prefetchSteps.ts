/**
 * 预读等待 + ACP 模块桥接步骤（S0 搬运，2026-11-29）
 *
 * 原文位置：`main.ts` T1.5 / T1.75。
 * - `awaitCriticalPrefetches`：阻塞等待关键预读（含 macOS Keychain），带启动性能打点；
 * - `startAcpModuleBridge`：**fire-and-forget**（失败只 warning），调用方不得 await。
 */
import {
  ensureKeychainPrefetchCompleted,
  ensureMdmPrefetchCompleted,
} from '@modules/infrastructure';
import {
  profileCheckpoint,
  profilePhaseEnd,
  profilePhaseStart,
} from '@openliri/infra/performance/StartupProfiler';

import type { OAuthStartupManager } from '@openliri/infra/oauth';
import type { BootStepDeps } from './bootStepTypes';

type OAuthPrefetchManager = Pick<
  OAuthStartupManager,
  'prefetch' | 'getPrefetchStatus'
>;

let oauthPrefetchStarted = false;

/** 测试用：重置 OAuth 启动预加载单次执行标记 */
export function resetOAuthPrefetchForTest(): void {
  oauthPrefetchStarted = false;
}

/**
 * #1267：T0 非阻塞触发 OAuth 持久化令牌预加载 + API 预连接。
 *
 * - 单次执行（重复调用不会重复 prefetch）；
 * - 开关由 `OAuthStartupManager`（支持 env/配置）控制；
 * - 任何失败只告警，不影响启动。
 */
export async function startOAuthPrefetch(
  deps: Pick<BootStepDeps, 'logger'>,
  injected?: OAuthPrefetchManager
): Promise<void> {
  if (oauthPrefetchStarted) return;
  oauthPrefetchStarted = true;
  try {
    const manager =
      injected ?? (await import('@openliri/infra/oauth')).oauthStartupManager;
    const status = manager.getPrefetchStatus();
    if (!status.enabled) {
      deps.logger.info('OAuth 启动预加载已禁用，跳过');
      return;
    }
    const result = await manager.prefetch();
    deps.logger.info('OAuth 启动预加载完成', {
      tokensLoaded: result.tokensLoaded,
      apiPreconnectSuccess: result.apiPreconnectSuccess,
      elapsedMs: result.elapsedMs,
    });
  } catch (err) {
    deps.logger.warning('OAuth 启动预加载失败（非致命）', {
      error: String(err),
    });
  }
}

/** T1.5: 等待关键预读取完成（macOS 额外等 Keychain） */
export async function awaitCriticalPrefetches(): Promise<void> {
  profileCheckpoint('T1_await_prefetch_start');
  profilePhaseStart('T1_await_prefetch');
  await ensureMdmPrefetchCompleted();
  if (process.platform === 'darwin') {
    await ensureKeychainPrefetchCompleted();
  }
  profilePhaseEnd('T1_await_prefetch');
  profileCheckpoint('T1_await_prefetch_end');
}

/**
 * T1.76: 启动环境能力探测（非阻塞；结果落盘并注入系统提示）
 *
 * 动态导入：快照模块静态依赖 `child_process`，本文件在启动面 ⇒ 静态导入会让
 * `lint:startup-graph` 的 eager 图增长（模块本身只需在 T1.76 触发时才求值）。
 */
export function startEnvironmentProfileProbe(deps: BootStepDeps): void {
  const { logger } = deps;
  void import('@openliri/infra/environment/environmentProfile')
    .then(({ startEnvironmentProbe }) => startEnvironmentProbe())
    .then((profile) => {
      if (!profile) {
        logger.warning('环境能力探测未完成，沿用静态平台提示（非致命）');
        return;
      }
      logger.info('环境能力快照已就绪', {
        host: profile.host,
        runner: profile.runner,
        commands: Object.keys(profile.commands).length,
      });
    })
    .catch((err) => {
      logger.warning('环境能力探测加载失败（非致命）', { error: String(err) });
    });
}

/** T1.75: 初始化 ACP 模块桥接（非阻塞，失败不影响主流程） */
export function startAcpModuleBridge(deps: BootStepDeps): void {
  const { logger } = deps;
  import('@modules/bootstrap/moduleBridge/ModuleBridgeSetup')
    .then(({ setupModuleBridgeOnStartup }) => {
      setupModuleBridgeOnStartup().catch((err) => {
        logger.warning('ACP 模块桥接初始化异常（非致命）', {
          error: String(err),
        });
      });
    })
    .catch((err) => {
      logger.warning('ACP 模块桥接加载失败（非致命）', {
        error: String(err),
      });
    });
}
