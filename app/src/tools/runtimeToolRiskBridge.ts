// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * runtimeToolRiskBridge — 把**模块治理表**的风险声明接到权限层（2026-12-13）
 *
 * ## 单一事实源
 * `MEDIA_TOOL_GOVERNANCE` 等治理表是模块工具风险的**唯一**声明处；`registerRuntimeToolMeta`
 * 把它们镜像进 `runtimeToolMeta`（运行期登记）。本模块只做**一条接线**：
 *
 * ```
 * 治理表 ──(registerRuntimeToolMeta)──> runtimeToolMeta ──(本桥)──> infra 权限判定
 * ```
 *
 * ## 为什么必须有
 * `deriveToolRiskClass()` / `resolveRiskClass()` 的声明链只认
 * ① `riskClassFor` ② `riskClass` ③ `getRiskClass`（内部查 `TOOL_EFFECTS`，只含内建名）。
 * 模块工具三者皆无 ⇒ 落 `UNDECLARED` ⇒ **只读工具每次调用都进 Inbox**（真机实证：
 * `media_info` / `media_qr_decode` 返回「需要用户批准 (risk: undeclared)」）。
 *
 * 分层约束（R00-001）：`permission`（infra）不得反向依赖 `tools/` ⇒ 方向只能是
 * app 组合根注入，本桥即注入点（与 `setPermissionToolResolver` 同范式）。
 *
 * ## 边界（fail-closed）
 * 未登记（治理表没覆盖）⇒ 返回 `undefined` ⇒ 仍判 `UNDECLARED` 并询问；
 * 本桥**不猜**、不按名字启发式补档。
 */

import { setRuntimeRiskDeclarationResolver } from '@openliri/infra/permission/types/RiskClass';
import { getRuntimeToolMeta } from './runtimeToolMeta';

let installed = false;

/**
 * 安装桥接（幂等）。必须在**工具注册前或首个工具调用前**执行一次；
 * `main.ts` 启动路径统一调用（REPL / HTTP-only / DAEMON 三种模式共用）。
 */
export function installRuntimeToolRiskBridge(): void {
  if (installed) return;
  installed = true;
  setRuntimeRiskDeclarationResolver((toolName) => {
    const meta = getRuntimeToolMeta(toolName);
    if (!meta?.riskClass) return undefined;
    return { riskClass: meta.riskClass, destructive: meta.destructive };
  });
}

/** 仅供测试：卸载桥接（避免跨用例污染权限层的进程级注入） */
export function uninstallRuntimeToolRiskBridgeForTest(): void {
  installed = false;
  setRuntimeRiskDeclarationResolver(null);
}
