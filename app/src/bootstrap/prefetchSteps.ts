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

import type { BootStepDeps } from './bootStepTypes';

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
