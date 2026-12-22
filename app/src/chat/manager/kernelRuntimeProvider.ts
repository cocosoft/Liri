/**
 * 阶段 P3（2026-12-22）：新内核运行时生产懒构造提供器。
 *
 * 默认关闭：仅当 scoped data dir 下存在 `session-kernel-canary.json` 策略文件时
 * 才构造 `KernelSessionRuntime` 并返回写入适配器；否则返回 null，旧链行为零变化。
 *
 * 目录约定：
 * - 内核事件根：`<dataDir>/session-kernel`
 * - 策略文件：`<dataDir>/session-kernel-canary.json`
 * - 旧投影：`<dataDir>/sessions/<worktreeHash>/<sessionId>/messages.jsonl`
 */
import { existsSync } from 'fs';
import { join } from 'path';
import {
  resolveScopedDataDir,
  resolveWorktreeHash,
} from '@openliri/infra/environment';
import { KernelSessionRuntime } from '@modules/session';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { SessionCanaryPolicyStore } from '@modules/session/kernel/SessionCanaryPolicy';
import { createKernelStreamAppend } from './kernelStreamAppend';
import { registerCloseHandler } from '../lifecycle/shutdownHooks';
import type { ScopedStreamAppend } from './sessionExecutionScope';

export const KERNEL_POLICY_FILE_NAME = 'session-kernel-canary.json';
export const KERNEL_SESSIONS_DIR_NAME = 'session-kernel';

export interface KernelRuntimeProviderOptions {
  /** 默认 resolveScopedDataDir()（测试可注入） */
  dataDir?: string;
  /** 默认 resolveWorktreeHash()（测试可注入） */
  worktreeHash?: string;
  /** 是否在 runtime 首次构造时注册进程关闭钩子（生产装配 true） */
  registerShutdown?: boolean;
}

export class KernelRuntimeProvider {
  private cachedKey = '';
  private disabledKey = '';
  private cachedAppend: ScopedStreamAppend | null = null;
  private runtime: KernelSessionRuntime | null = null;
  private shutdownRegistered = false;

  constructor(private readonly options: KernelRuntimeProviderOptions = {}) {}

  private resolveContext(): { dataDir: string; hash: string; key: string } {
    const dataDir = this.options.dataDir ?? resolveScopedDataDir();
    const hash = this.options.worktreeHash ?? resolveWorktreeHash();
    return { dataDir, hash, key: `${dataDir}|${hash}` };
  }

  getKernelStreamAppend(): ScopedStreamAppend | null {
    const { dataDir, hash, key } = this.resolveContext();
    if (this.cachedKey === key) return this.cachedAppend;
    if (this.disabledKey === key) return null;

    const policyPath = join(dataDir, KERNEL_POLICY_FILE_NAME);
    if (!existsSync(policyPath)) {
      this.disabledKey = key;
      this.cachedKey = key;
      this.cachedAppend = null;
      return null;
    }

    const port = new JsonlSessionPersistence(
      join(dataDir, KERNEL_SESSIONS_DIR_NAME)
    );
    const store = new SessionCanaryPolicyStore(policyPath);
    const runtime = new KernelSessionRuntime({
      port,
      store,
      legacyFilePathForSession: (sessionId) =>
        join(dataDir, 'sessions', hash, sessionId, 'messages.jsonl'),
    });
    const append = createKernelStreamAppend(runtime);
    this.runtime = runtime;
    this.cachedAppend = append;
    this.cachedKey = key;
    if (this.options.registerShutdown && !this.shutdownRegistered) {
      this.shutdownRegistered = true;
      registerCloseHandler(() => this.close());
    }
    return append;
  }

  async close(): Promise<void> {
    const runtime = this.runtime;
    this.runtime = null;
    this.cachedKey = '';
    this.cachedAppend = null;
    if (runtime) await runtime.close();
  }
}

export function createKernelRuntimeProvider(
  options?: KernelRuntimeProviderOptions
): KernelRuntimeProvider {
  return new KernelRuntimeProvider(options);
}
