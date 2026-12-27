// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 沙箱运维端口（service 层，2026-12-27 P1-2）
 *
 * 背景：infrastructure handler 需要读取沙箱配置、探测三平台能力并清理模块级探测缓存。
 * 原先直接动态导入 app 层 `@modules/sandbox`（R00-003 infrastructure -> sandbox）。
 * 现改为组合根通过 `CoreApiAppDeps.sandboxOps` 注入窄端口，service 只依赖本契约。
 *
 * 约束：
 * - 本文件只定义端口与最小 DTO，**不引用 app 层类型**；
 * - 实现方（`entrypoints/coreApiAppDepsFacades.ts` 的 `createSandboxOpsFacade`）
 *   每次调用再动态导入 `@modules/sandbox`，保持原有惰性加载时机；
 * - 未注入时 `CoreAPIImpl.getSandboxOps()` fail-closed 抛错，不静默回退。
 */

/** 沙箱配置视图（仅暴露探针/写入校验所需字段） */
export interface SandboxOpsConfigDto {
  enabled: boolean;
  bashEnabled: boolean;
  failClosed: boolean;
  bashExtraWritablePaths: string[];
}

/** 三平台能力探测结果视图（公共子集） */
export interface SandboxOpsCapabilityDto {
  available: boolean;
  reason?: string;
  path?: string;
  present?: boolean;
  runnable?: boolean | null;
  reasonCode?: string;
}

/**
 * 沙箱只读运维能力端口。
 *
 * `clearDetectorCaches()` 必须同时清理 Linux / macOS / Windows 三平台模块级缓存，
 * 以保持“保存沙箱开关后探针立即看到新结论”的既有语义。
 */
export interface SandboxOpsPort {
  readLandlockConfig(): SandboxOpsConfigDto;
  isEvalBashLandlockForced(): boolean;
  detectLinux(): Promise<SandboxOpsCapabilityDto>;
  detectMac(): SandboxOpsCapabilityDto;
  detectWindows(): SandboxOpsCapabilityDto;
  resolveLandlockHelperPath(): string;
  clearDetectorCaches(): void;
}
