// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * taskSessionPolicyPort —— 长程任务**策略快照**的会话侧端口（P2，2026-11-04）
 *
 * 为什么是**模块级端口**而不是构造入参：`getOrCreateOrchestrator(taskId)` 有 6 个入口
 * （会话内升级、`POST /v1/pdca/start`、CLI `/goal`、阶段链子任务、启动恢复、HTTP 快照），
 * 逐个注入必然漏 —— 与 `setStepLoopFactory`（2026-10-08 长程「执行不了」根因）同款教训。
 * 因此由 chat 层在装配时**注册一次**，tasks 层按需取用；未注册 ⇒ 捕获/重放均为 no-op
 *（不影响任务执行，只是没有策略固定）。
 *
 * 实现方（`chat/manager/facadeWiring`）：
 * - `capture`：读会话 metadata 的 `permission_mode` / `approvalMode` + 工作区根；
 * - `applyReplay`：把重放补丁写回**内存会话**（不落库 —— 用户当前设置不被任务篡改）。
 */

import type { WorkMode } from '@openliri/infra/utils/contracts/workMode';
import type {
  PolicyReplayPatch,
  PolicySnapshotInput,
} from './policySnapshot.js';

/** 会话侧策略访问面（由 chat 层实现） */
export interface TaskSessionPolicyPort {
  /** 采样会话当前的策略输入（无会话 ⇒ `undefined`） */
  capture: (sessionId: string) => PolicySnapshotInput | undefined;
  /** 应用重放补丁（仅内存；缺字段 = 不改动） */
  applyReplay: (sessionId: string, patch: PolicyReplayPatch) => void;
  /**
   * 2026-12-13：会话级**生效**审批模式（不是"声明值"）。
   *
   * 为什么单独一个方法：`capture` 的 `approvalMode` 是**声明值**（用于策略快照重放，
   * 语义必须保持"当时显式设置了什么"）；而步骤工具授权要的是**实际生效值** ——
   * 本地桌面会话缺省 `auto-local`（`resolveSessionApprovalMode` 单一判定）。
   * 此前授权直接用声明值 ⇒ 本地会话的 `auto-local` 在 LRO 步骤里永不生效（与聊天链不同源）。
   *
   * 可选：未实现 ⇒ 授权回落到 `capture().approvalMode`（行为与改造前一致）。
   */
  resolveApprovalMode?: (sessionId: string) => 'ask' | 'auto-local';
  /**
   * 2026-12-28：会话级生效工作模式（`metadata.workMode`）。
   * 用于 LRO 步骤工具的 Plan Mode 只读边界；未实现 ⇒ 不注入（行为不变）。
   */
  resolveWorkMode?: (sessionId: string) => WorkMode | undefined;
}

let port: TaskSessionPolicyPort | undefined;

/** 注册/注销端口（装配期调用一次；`undefined` = 注销，供测试隔离） */
export function setTaskSessionPolicyPort(
  next: TaskSessionPolicyPort | undefined
): void {
  port = next;
}

/** 取当前端口（未注册 ⇒ `undefined`，调用方按 no-op 处理） */
export function getTaskSessionPolicyPort(): TaskSessionPolicyPort | undefined {
  return port;
}
