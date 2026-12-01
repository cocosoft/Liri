/**
 * channels 对 **service 值入口**的推送注入端口（2026-12-01，packages 独立化 P2）
 *
 * **为什么需要**：`packages/channels` 与 `packages/service` 曾互相 import（service 用
 * channels 的注册表/桥接，channels 用 service 的执行归属 / Inbox 审批 / 文件注册）⇒
 * 包级双向依赖，channels 无法在 without-service 的前提下收敛依赖面。
 *
 * **注入方式**：实现由 app 组合根在启动期推送注册
 * （`app/src/entrypoints/spiWiring.ts`，与 `runtimePorts.ts#registerChannelCoreApiProvider`
 * 同法）。channels 内只保留**结构契约**（`ChannelExecutionManager` / `ChannelInboxManager` /
 * `ChannelFileRegistry`），不 import 任何 service 值。
 *
 * 未注册时 {@link getChannelServicePorts} **抛错**（fail-closed）：调用点均已有 try/catch
 * 或处于启动期，不会静默丢能力（CS03 / AR-3）。
 */

import type { AbortReason } from '@shared/types/abort-reason';
import type {
  RegisterFileInput,
  RegisterFileResult,
} from '@shared/types/file-registry';
import type { InboxApprovalOutcome, InboxItem } from '@shared/types/inbox';
import type {
  OwnershipEventInput,
  SessionOwner,
} from '@shared/types/ownership';

/** 执行租约的结构面（service 的 `ExecutionLease` 直接满足） */
export interface ChannelExecutionLease {
  readonly executionId: string;
  isCurrent(): boolean;
  release(): void;
}

/** 执行管理器的结构面（service 的 `ExecutionManager` 直接满足） */
export interface ChannelExecutionManager {
  acquire(
    sessionId: string,
    messageId?: string,
    workItemId?: string
  ): ChannelExecutionLease;
  requestCancel(executionId: string, reason: AbortReason | string): boolean;
  /** 结算：成功（fencing 失败时由调用方 catch 忽略） */
  complete(executionId: string): void;
  /** 结算：失败（同上） */
  fail(executionId: string, error: unknown): void;
  /** 两段式取消：第二段确认（`CANCEL_REQUESTED` → `CANCELLED`） */
  confirmCancel(executionId: string): boolean;
}

/** Inbox 管理器的最小结构面（只列 channels 实际使用的方法） */
export interface ChannelInboxManager {
  get(id: string): Promise<InboxItem | null>;
  getBySession(sessionId: string): Promise<InboxItem[]>;
  linkSession(sessionId: string, inboxItemId: string): Promise<void>;
}

/** 文件注册表的结构面（service 的 `FileRegistry` 直接满足） */
export interface ChannelFileRegistry {
  registerFile(input: RegisterFileInput): Promise<RegisterFileResult>;
}

export interface ChannelServicePorts {
  execution: {
    getManager(): ChannelExecutionManager;
    getSessionOwner(sessionId: string): Promise<SessionOwner>;
    emitDecision(input: OwnershipEventInput): void;
  };
  inbox: {
    resolveApproval(
      id: string,
      reply: string,
      selectedOption?: string,
      options?: { deferResume?: boolean }
    ): Promise<InboxApprovalOutcome>;
    manager(): ChannelInboxManager;
  };
  files: {
    registry(): ChannelFileRegistry;
  };
}

let ports: ChannelServicePorts | undefined;

/** 组合根注册（app 启动期一次性调用；传 `undefined` 可清除，供测试） */
export function registerChannelServicePorts(
  next: ChannelServicePorts | undefined
): void {
  ports = next;
}

/**
 * 取 service 端口；未注册 ⇒ 抛错（fail-closed）。
 *
 * 调用点要么在 try/catch 内（降级已被显式处理），要么处于 app 启动后的热路径
 * （此时组合根已完成注册）。
 */
export function getChannelServicePorts(): ChannelServicePorts {
  if (!ports) {
    throw new Error(
      '[channels] service 端口未注册：请在 app 启动期调用 registerChannelServicePorts(...)'
    );
  }
  return ports;
}
