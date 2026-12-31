// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 沙箱端口 SPI（core 层端口）—— 2026-10-01 台账 D-154（`R00-001`）
 *
 * **问题**：**security** 层的 `SecurityIntegration`（值引用）与 `CompleteSecuritySystem`
 * （type-only）需要命令级沙箱判定（`shouldUseSandbox` / `isSandboxingEnabled` /
 * `updateSettings`）⇒ 直接 `import { SandboxManager } from '@modules/sandbox'`
 * ⇒ 构成 **`security(infra) -> sandbox(app)` 倒挂**（共 **2 处**）。
 *
 * **方案**：与既有 SPI **同构**（D-144 `IAgentToolPort` / D-147 `ITaskRegistryPort`）——
 * core 定义端口与**转发代理**；实现在 `registerSandboxSpi()`（组合根缝，entry 层）
 * 内**动态导入** `sandbox` 后注入。
 *
 * **为什么是"三个方法的领域化能力"而不是"传 `SandboxManager` 类型"**：把 `SandboxManager`
 * 这一 app 实现类的类型暴露给 core，会让 core 契约绑定 app 实现细节；改为只描述
 * "判断是否该走沙箱 / 沙箱是否启用 / 更新设置"三条**语义**，输入经 `Record<string, unknown>`
 * 边界由实现侧收窄。
 *
 * **未注册时**：布尔方法返回 `false`，`updateSettings` 为 no-op —— 与既有 SPI 的空值语义一致。
 *
 * **2026-10-01 D-157 扩展**（`permission -> sandbox` 倒挂收口）：新增
 * `hasWorkspacePermission()` —— `permission`(infra) 的 `PermissionService.canAccessFile()`
 * 原直接消费 `sandbox` 的 `globalWorkspaceManager`（真实运行时依赖 ⇒ 不可下沉），
 * 故按本 SPI **同一端口**（CS01：同域不另起端口）补一条**最小能力**方法；未注册时返回 `false`
 * （fail-closed，与 `shouldUseSandbox` 同向）。
 *
 * **2026-10-01 D-200 扩展**（`infrastructure -> sandbox` 倒挂收口，子批 C）：新增
 * `isWorkspacePermissionDenied()` 与 `getRuntimeStatus()` —— `infrastructure` 的两个 handler
 * （`handler-utils.ts` · `sandbox-handlers.ts`）原**静态** `import { … } from '@modules/sandbox'`
 * ⇒ 倒挂。仍按 CS01 **同一端口**补最小能力（D-157 同法，不另起端口）。
 * ⚠️ `isWorkspacePermissionDenied` 与既有 `hasWorkspacePermission` 在「默认工作区不存在」
 * 分支上**取舍相反**，见其文档；**不可互相替代**。
 */

import type { SandboxPermission } from '../sandboxPermission.js';

/**
 * 沙箱运行时状态快照（**最小投影** —— `sandbox-handlers.ts` 的 `GET /v1/sandbox/status` 读取面）
 *
 * 子字段均为**不透明值**（handler 仅原样进 JSON，不读其内部字段）⇒ 用 `unknown` 承载，
 * 不为其建 DTO（避免过度设计，同 `AgentRunDto` 与 `getActiveAgents()` 的分界）。
 */
export interface SandboxRuntimeStatus {
  /** 沙箱运行时是否启用（`SandboxManager.isSandboxingEnabled()`） */
  runtimeEnabled: boolean;
  /** 当前生效设置（`SandboxManager.getSettings()`） */
  settings: unknown;
  /** 当前生效约束（`SandboxManager.getConstraints()`） */
  constraints: unknown;
  /** 违规事件数（`getViolations().length`） */
  violationCount: number;
  /** 进程统计（`processRegistry.getStats()`） */
  processStats: unknown;
  /** 资源汇总（`resourceLimitManager.getSummary()`） */
  resourceSummary: unknown;
  /** 活跃工作区数（`globalWorkspaceManager.list().size`） */
  activeWorkspaceCount: number;
  /**
   * 当前生效的隔离模式（`resolveSandboxExecutionSignal().mode`；P1-1）。
   * `'none'` ⇒ 无隔离证据（如 Windows 桌面）⇒ 权限级别不参与豁免判定，
   * UI 据此诚实降级（禁用级别控件）。取值域见 app 侧 `SandboxExecutionMode`。
   */
  runtimeIsolation: string;
  /**
   * A5-①（2026-11-05）：沙箱姿态与 fail-open 风险（可选；未注册 / 旧实现 ⇒ 缺省）。
   *
   * 供设置页把「当前到底受不受内核级约束」如实展示给用户；
   * `openRiskCodes` 为**语言中立编码**（前端按码取 i18n 文案，CS02）。
   */
  posture?: {
    mode: string;
    permissionLevel: string;
    /**
     * P2（2026-11-07）：bash 的隔离状态原因
     *（`enforced` / `windows-enforced` / `switch-off` / `windows-switch-off`）。
     * 2026-11-27 补齐：该字段此前已在实现里返回、本契约漏登记。
     */
    bashSandboxReason?: string;
    landlock: {
      enabled: boolean;
      bashEnabled: boolean;
      failClosed: boolean;
      available: boolean;
    };
    /**
     * S7-a（2026-11-28）：fail-open 姿态布尔值（`!landlock.failClosed`）。
     *
     * 与 `openRiskCodes` 的 `landlock-fail-open` 同源；供状态页/围栏直接消费，
     * 不必从风险数组反推。只做描述，不参与任何裁决。
     */
    failOpen: boolean;
    /**
     * 2026-11-26：命令工具的**写隔离是否真的生效**（总开关 + 平台能力）。
     * 2026-11-27 补齐：该字段此前已在实现里返回、本契约漏登记。
     */
    shellWriteIsolated?: boolean;
    /**
     * 2026-11-27（A 组）：写隔离的**具体后端**
     *（`landlock` / `sandbox-exec` / `windows-low-il` / `none`）。
     *
     * 只用于**展示**：沙箱豁免（S1）仍只看 `mode`，本字段不参与任何裁决。
     */
    shellWriteIsolation?: string;
    /**
     * 2026-11-27（A 组）：平台沙箱的**能力探测细节**（回答"为什么没隔离"）。
     *
     * `available` **不看总开关**（总开关见 `landlock.enabled`）；`reasonCode` 为语言中立编码，
     * `reason` 仅供排障阅读；`runnable` 仅 Windows（`helper --probe` 实测结论，`null` = 未探测）。
     */
    capabilities?: {
      platform: string;
      available: boolean;
      reasonCode?: string;
      reason?: string;
      runnable?: boolean | null;
    };
    openRiskCodes: string[];
    /** A5-①：解释器命令需人工确认（`BASH_INTERPRETER_GUARD`，默认关） */
    bashInterpreterGuard?: boolean;
  };
  /**
   * S7-a（2026-11-28）：治理闭环（`GovernanceManager`）的**生效姿态**。
   *
   * `sandboxEnforced=false` ⇒ 治理层的「沙箱约束校验」与设置页展示的
   * `excludedCommands` 不参与执行判定（仅展示）；状态页据此如实标注。
   * 取值来自 `governanceConfigManager.getConfig().enforceSandbox`（运行时真源）。
   */
  governance?: {
    sandboxEnforced: boolean;
  };
}

/** 沙箱端口（core 侧契约） */
export interface ISandboxPort {
  /** 判断给定命令是否应走沙箱（未注册时返回 `false`） */
  shouldUseSandbox(input: Record<string, unknown>): boolean;
  /** 沙箱是否已启用（未注册时返回 `false`） */
  isSandboxingEnabled(): boolean;
  /** 更新沙箱设置（未注册时为 no-op） */
  updateSettings(settings: Record<string, unknown>): void;
  /**
   * 默认工作区是否拥有指定权限（未注册 / 默认工作区不存在时返回 `false`）
   *
   * 实现侧对应「按**请求身份**取默认工作区」：
   * `getScopedDefaultWorkspace()?.hasPermission(permission) ?? false`
   *（多租户 P3，2026-10-21 —— 本地身份取宿主 `'default'`，已认证取自己的分区实例）。
   */
  hasWorkspacePermission(permission: SandboxPermission): boolean;
  /**
   * 默认工作区**存在但缺少**指定权限时为 `true`；默认工作区**不存在**时为 `false`（**放行**）。
   *
   * ⚠️ **与 `hasWorkspacePermission` 的差异只在「默认工作区不存在」分支**（实证：全仓无
   * `create('default')` ⇒ 该分支是**实际生效**分支）：
   * | 情形 | `hasWorkspacePermission` | 本方法 |
   * |---|---|---|
   * | 工作区存在且有权 | `true` | `false` |
   * | 工作区存在但无权 | `false` | `true` |
   * | 工作区不存在 | `false`（**fail-closed**） | `false`（**放行**） |
   *
   * 前者供 `PermissionService.canAccessFile`（安全判定，缺省拒绝）；
   * 本方法供 `handler-utils.checkFilePathPermission`（保持其**既有放行**行为）⇒ **不可互相替代**。
   *
   * 实现侧对应 `const ws = getScopedDefaultWorkspace(); return ws ? !ws.hasPermission(p) : false;`
   *（同上：按请求身份解析默认工作区）
   * （未注册时返回 `false` = 放行，与实现侧「无默认工作区」分支同向）。
   */
  isWorkspacePermissionDenied(permission: SandboxPermission): boolean;
  /**
   * 按**当前配置**刷新当前身份的默认工作区权限位（P1-2，2026-10-27）。
   * 权限位是工作区创建时快照 ⇒ 改级别后调用本方法即时生效；
   * `false` = 当前身份尚无默认工作区（不建、不报错）。
   */
  refreshDefaultWorkspacePermissions(): boolean;
  /** 沙箱运行时状态快照（未注册时返回全零快照，见 `SandboxRuntimeStatus`） */
  getRuntimeStatus(): SandboxRuntimeStatus;
  /**
   * P0（2026-12-07）：Windows 控制面完整性巡检（只读）。
   *
   * 非 Windows / 未注册 ⇒ 返回空结果（`ok: true`），不伪造失败。
   */
  inspectIntegrity?(
    options?: SandboxIntegrityInspectOptions
  ): Promise<SandboxIntegrityReport>;
  /**
   * P0（2026-12-07）：Windows 控制面完整性自愈。
   *
   * 默认只修应用自有目录（`~/.pyapp` 控制面）；项目根等非应用目录跳过并如实返回。
   * 显式传入 `includeProjectRoot: true` 表示用户确认修复项目根自身显式 Low。
   */
  repairIntegrity?(
    options?: SandboxIntegrityRepairOptions
  ): Promise<SandboxIntegrityHealReport>;
}

/** 完整性巡检作用域选项：可显式带会话 worktree cwd 并扫描子孙 */
export interface SandboxIntegrityInspectOptions {
  cwd?: string;
  scan?: boolean;
}

/** 完整性自愈的显式选项（用户确认后才允许扩大修复范围） */
export interface SandboxIntegrityRepairOptions {
  includeProjectRoot?: boolean;
  cwd?: string;
}

/** 完整性巡检结果（语言中立，供 HTTP 直接序列化） */
export interface SandboxIntegrityReport {
  ok: boolean;
  low: Array<{ path: string; source: string }>;
  unreadable: string[];
}

/** 完整性自愈结果 */
export interface SandboxIntegrityHealReport {
  repaired: string[];
  skipped: string[];
  failures: Array<{ path: string; error: string }>;
  posture: SandboxIntegrityReport;
}

/** SPI 服务标识符常量 */
export const SANDBOX_SERVICE_ID = 'core.spi.ISandboxPort';

// ---------------------------------------------------------------------------
// 内部 SPI 服务引用：由 registerSandboxSpi 在启动时设置。
// security 层通过 resolveSandbox() 获取，避免直接 import app 层 sandbox。
// ---------------------------------------------------------------------------

let _service: ISandboxPort | null = null;

/** 未注册时的**空状态快照**（空对象语义，同本端口既有「未注册 ⇒ 空值/空操作」纪律，非 Mock 数据） */
const _EMPTY_RUNTIME_STATUS: SandboxRuntimeStatus = {
  runtimeEnabled: false,
  settings: null,
  constraints: null,
  violationCount: 0,
  processStats: null,
  resourceSummary: null,
  activeWorkspaceCount: 0,
  runtimeIsolation: 'none',
};

/** 转发**代理**（延迟绑定，同 `resolveBroadcast()` 语义；注册前为空值语义） */
const _proxy: ISandboxPort = {
  shouldUseSandbox: (input) => _service?.shouldUseSandbox(input) ?? false,
  isSandboxingEnabled: () => _service?.isSandboxingEnabled() ?? false,
  updateSettings: (settings) => _service?.updateSettings(settings),
  hasWorkspacePermission: (permission) =>
    _service?.hasWorkspacePermission(permission) ?? false,
  isWorkspacePermissionDenied: (permission) =>
    _service?.isWorkspacePermissionDenied(permission) ?? false,
  refreshDefaultWorkspacePermissions: () =>
    _service?.refreshDefaultWorkspacePermissions() ?? false,
  getRuntimeStatus: () => _service?.getRuntimeStatus() ?? _EMPTY_RUNTIME_STATUS,
  inspectIntegrity: async (options) =>
    _service?.inspectIntegrity?.(options) ?? {
      ok: true,
      low: [],
      unreadable: [],
    },
  repairIntegrity: async (options) =>
    _service?.repairIntegrity?.(options) ?? {
      repaired: [],
      skipped: [],
      failures: [],
      posture: { ok: true, low: [], unreadable: [] },
    },
};

/** 获取沙箱端口（未注册时返回空值语义代理） */
export function resolveSandbox(): ISandboxPort {
  return _proxy;
}

/**
 * 注册沙箱 SPI 实现到 DI 容器（**推送模型**）
 *
 * 实现体由 **entry** 侧装配模块（`entrypoints/spiWiring.ts`）构建后传入；
 * 此函数**不产生静态跨层依赖**。
 *
 * @param container - DI 容器实例
 * @param service - 已构建的端口实现
 */
export async function registerSandboxSpi(
  container: {
    registerDescriptor: <T>(desc: {
      id: string;
      factory: () => T;
      scope: 'singleton' | 'transient' | 'request';
    }) => void;
  },
  service: ISandboxPort
): Promise<void> {
  _service = service;

  container.registerDescriptor<ISandboxPort>({
    id: SANDBOX_SERVICE_ID,
    factory: () => _service as ISandboxPort,
    scope: 'singleton',
  });
}
