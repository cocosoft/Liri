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
 * 安全模块导出
 *
 * 使用向导：
 *   ✅ 推荐：外部代码使用 completeSecuritySystem（完整安全系统门面）
 *   ✅ 类型：使用 ICompleteSecuritySystem / SecurityCheckResult 等类型接口
 *   ⚠️ 内部组件通过门面方法访问，不直接引用
 *
 *   import { completeSecuritySystem } from '@openliri/infra/security';
 *   import type { ICompleteSecuritySystem } from '@openliri/infra/security';
 */

// ==================== 门面 API ====================
export {
  CompleteSecuritySystem,
  completeSecuritySystem,
} from './CompleteSecuritySystem';
export type {
  ICompleteSecuritySystem,
  SecurityCheckResult,
  AuditRecord,
  SecurityConfig,
  SecurityReport,
} from './CompleteSecuritySystem';
export { SecurityLevel } from './CompleteSecuritySystem';

// ==================== 桥接接口（供内部使用，外部通过门面访问） ====================
export {
  SecurityIntegrationService,
  securityIntegrationService,
} from './SecurityIntegration';

// ==================== 安全审计日志 ====================
export {
  logSecurityAuditEvent,
  queryAuditLogs,
  getAuditLogStats,
  clearAuditLogs,
  truncateCommand,
  rotateLogIfNeeded,
} from './SecurityAuditLogger';
export type {
  SecurityAuditEvent,
  AuditSessionContext,
  AuditLogFilter,
} from './SecurityAuditLogger';

// ==================== 向后兼容导出（@deprecated — 请使用门面 API 替代） ====================
// Bash 安全分析
export {
  BashSecurityAnalyzer,
  // 2026-11-12：权限层在建审批卡前判断"批了也跑不了"的命令（结构性硬拒）
  isUnconditionallyDeniedBashCommand,
} from './BashSecurityAnalyzer';
export {
  isPathTraversal,
  sanitizePath,
  preExecutionCheck,
  sanitizeInput,
  encrypt,
  decrypt,
  generateEncryptionKey,
} from './securityUtils';

// 沙箱管理（security/SandboxManager 已删除：零消费遗留，P0 清理）

// 权限管理（T-①05 D1/D3：改名消歧 —— 与 permission/PermissionManager 主管理器区分）
export { SecurityPermissionView } from './SecurityPermissionView';

// 审计
export { SecurityAudit } from './SecurityAudit';
// TR-12-B（2026-09-22）：内容 hash 经门面导出（安全模块禁止子路径导入）
export { hashContent } from './services/HashUtils';
export { runSecurityAudit } from './audit';
export type { SecurityAuditReport } from './audit';

// 加密与敏感数据处理
export {
  CryptoUtils,
  ENCRYPTION_ALGORITHMS,
  DEFAULT_ENCRYPTION_OPTIONS,
  SensitiveDataService,
  sensitiveDataService,
  SensitiveErrorType,
  CredentialManager,
  credentialManager,
} from './services';
export type {
  EncryptionOptions,
  SensitiveError,
  SensitiveDataConfig,
  Credential,
  CredentialType,
  CredentialScope,
  EncryptedCredential,
  CredentialAuditEntry,
} from './services';

// ==================== 策略模块 ====================
export {
  filterMcpServersByPolicy,
  doesEnterpriseMcpConfigExist,
  excludeCommandsByServer,
  excludeResourcesByServer,
  ChannelPermissionRelay,
  getChannelPermissionRelay,
  clearChannelPermissionRelay,
  createChannelPermissionCallbacks,
  isChannelPermissionRelayEnabled,
  sendChannelPermissionRequest,
  setChannelPermissionConfig,
  getChannelPermissionConfig,
  removeChannelPermissionConfig,
  checkResourcePermission,
  checkToolPermission,
  isResourceAccessAllowed,
  isToolAccessAllowed,
  channelPermissions,
  imageSanitizationPolicy,
} from './policy';
export type {
  MCPServerPolicy,
  PermissionBehavior,
  ResourcePermission,
  ToolPermission,
  ChannelPermissionConfig,
  ChannelPermissionResponse,
  ChannelPermissionCallbacks,
  DefaultChannelPermissionCallbacks,
} from './policy';

// ==================== 扫描模块 ====================
export {
  scanMemoryForSecrets,
  containsSecrets,
  sanitizeSecrets,
} from './scanner/secret';
export type { MemorySecretMatch } from './scanner/secret';

// ==================== Bash allowlist 匹配 ====================
// 2026-10-01（台账 D-154）：自 `tools/BashAllowlistMatcher` **归位 security/**（安全域逻辑），
// 原跨层边 `security`(infra) → `tools`(app) 随之消除。
export {
  checkBashAllowlist,
  isReadOnlyBashCommand,
} from './BashAllowlistMatcher';
export type { AllowlistResult } from './BashAllowlistMatcher';

// ==================== 回滚模块 ====================
export type { RollbackPermissionCheckFn } from './rollback';

export { FILE_CHANGE_DELETED } from './rollback';

export type {
  FileChange,
  FileChangeType,
  FileStat,
  ScanStatus,
  SnapshotStatus,
  RoundSnapshot,
  UndoResult,
  TimelineEntry,
  StorageUsage,
  SnapshotCleanupPolicy,
  UndoGuardState,
  RedoConflict,
  WalEntry,
  SessionIndexEntry,
  InjectStrategy,
  FileOperation,
  RedoResult,
} from './rollback';
export {
  FileOperationTracker,
  createRoundSnapshot,
  loadSnapshot,
  deleteRoundSnapshot,
  listSessionSnapshots,
  updateSessionIndex,
  getTotalSnapshotSize,
  cleanupInterruptedRounds,
  cleanupRoundTempFiles,
  enforceSnapshotQuota,
  onApplicationStart,
  executeUndo,
  previewUndo,
  detectRedoConflicts,
  recoverFromCrash,
  detectUserModifications,
  findDependentRounds,
  cleanupOrphanFiles,
  executeRedo,
  canRedo,
  generateUndoContext,
  generateDetailedUndoContext,
  shouldInjectContext,
  RollbackIntegration,
  // 2026-11-28：计划执行轮（PDCA / 长程任务）的录制单元与活动登记
  PlanFileRound,
  getPlanRoundIntegration,
  clearPlanRounds,
  xxHash,
  encodeFilePath,
  xxHashBuffer,
} from './rollback';

// ==================== 类型导出 ====================
export type {
  SecurityAnalysisResult,
  SecurityPattern,
  SecurityBehavior,
  RiskLevel,
  SecurityCheckContext,
  SecurityDecision,
} from './types';
// P0-3（`security-decision-verdict.md`）：统一安全决策词汇（四态 + 深扫状态 + 单调合并）
export type { SecurityVerdict, DeepScanStatus } from './decision';
export {
  SECURITY_VERDICTS,
  combineVerdicts,
  isPermissive,
  verdictFromBehavior,
  verdictFromScanStatus,
} from './decision';
export type {
  CommandSemantic,
  CommandSemanticPattern,
} from './commandSemantics';
export type { DestructiveCommandConfig } from './destructiveCommandWarning';
export type { ReadOnlyValidationOptions } from './readOnlyValidation';
export type {
  PermissionBehavior as PermissionCheckBehavior,
  PermissionCheckResult,
  PermissionCheckFn,
  PermissionDenialRecord,
  PermissionDenialSummary,
} from './PermissionWrapper';
export type { RedactConfig, RedactMode } from './redact';
export type {
  InjectionSeverity,
  InjectionDetectionResult,
  DetectionLevel,
  DetectionResult,
  ThreatMatch,
  InvisibleCharMatch,
  UnicodeSanitizeResult,
  ContextFileType,
  ContextFileEntry,
} from './injection';
export {
  PromptInjectionDetector,
  getPromptInjectionDetector,
  resetPromptInjectionDetector,
  UnicodeSanitizer,
  getUnicodeSanitizer,
  // CS01 归一化（2026-10-07）：不可见 Unicode 单一事实源
  INVISIBLE_UNICODE_RANGES,
  isInvisibleCodePoint,
  containsInvisibleChars,
  countInvisibleChars,
} from './injection';
export type { InvisibleUnicodeRange } from './injection';
export type {
  SecurityPatternEntry,
  PatternUpdateEvent,
  PatternLibraryConfig,
} from './patterns';
// U-21（批次⑤，2026-10-17）：统一危险规则集入桶（原只有叶子直连）
export {
  DELETION_RULES,
  ALL_UNIFIED_RULES,
  // P2-2（2026-11-03）：PowerShell 删除别名单一来源（PowerShellTool / SandboxSecurityChecker 共用）
  POWERSHELL_DELETION_ALIASES,
  // P5（2026-11-11）：auto 模式命令令牌表（硬拦 = deny / 审批 = ask）
  AUTO_MODE_HARD_DENY_TOKENS,
  AUTO_MODE_APPROVAL_TOKENS,
  // 2026-11-11：命令等价组归一表（组内任一成员 ⇒ 同组等价写法）
  COMMAND_EQUIVALENCE_GROUPS,
  COMMAND_ALIASES,
  expandTokenAliases,
  // 2026-11-12（P1）：命令语义注册表（单一来源）
  COMMAND_SPECS,
  approvalTokensFromSpecs,
  denyTokensFromSpecs,
  equivalenceGroupsFromSpecs,
  readonlySubcommandsFor,
  // 2026-12-08：git 危险配置面（alias/sshCommand/pager/-c 注入）统一判据
  isDangerousGitConfigSurface,
} from './patterns';
export type { UnifiedRulePlatform } from './patterns';
// P2-3（2026-11-03）：只读命令目录单一来源（bash / cmd / PowerShell 按 shell 引用）
export {
  READ_ONLY_BASE_COMMANDS,
  BASH_READ_ONLY_PREFIX_PATTERNS,
  POWERSHELL_READ_ONLY_PREFIX_PATTERNS,
  VERSION_ONLY_QUERY_PATTERN,
  GIT_READ_ONLY_PATTERN,
  // P3-2（2026-11-16）：git 参数级禁区 + 收窄查询形态 + 统一判定入口（防 pager 注入）
  GIT_READ_ONLY_FORBIDDEN_ARGS,
  GIT_READ_ONLY_QUERY_PATTERN,
  isGitReadOnlyCommand,
  GIT_READ_ONLY_SUBCOMMANDS,
  BASH_QUICK_READ_ONLY_COMMANDS,
  POWERSHELL_ALLOWED_COMMAND_PREFIXES,
  POWERSHELL_READ_ONLY_COMMAND_PATTERNS,
  AUTO_MODE_READONLY_COMMANDS,
  AUTO_MODE_GIT_READONLY_SUBCOMMANDS,
  // 2026-11-12（P1c）：集群 / 容器 / 代码托管的只读子命令（命令语义注册表引用它们）
  AUTO_MODE_KUBECTL_READONLY_SUBCOMMANDS,
  AUTO_MODE_DOCKER_READONLY_SUBCOMMANDS,
  AUTO_MODE_GH_READONLY_SUBCOMMANDS,
  // P0（2026-11-22）：只读命令的「参数级禁区」唯一判据（主链 / auto 档共用）
  findReadonlyArgViolation,
} from './readOnlyCommands';
export type { ReadonlyArgViolation } from './readOnlyCommands';
export { getRedactMiddleware } from './redact';
// U-21（批次⑦，2026-10-17）：scanners/validators/bash/files 子入口入桶
export { createSecurityScanner } from './scanners/SecurityScanner';
export { inputValidator } from './validators/InputValidator';
export { parseForSecurity, isDangerousCommand } from './bash/BashAST';
export { getReadProtectionService } from './files/ReadProtectionService';
export type { RedactResult, ObjectRedactResult } from './redact';
export type { RedactStats } from './redact';
// R4（2026-11-17）：文本去敏的唯一出口（采样 / 审批预览共用，含黄金样本单测）
export {
  redactSensitiveText,
  buildRedactedInputPreview,
  SENSITIVE_TEXT_PLACEHOLDER,
} from './redact';
export type { SensitiveTextRedactResult } from './redact';
// A3（2026-10-09）：敏感环境变量剥离单一事实源（供 BashTool spawn / hooks 脚本执行复用）
// 第九轮审查 §五（2026-10-09）：新增**调用方 env** 清理（执行控制键 + 敏感键）
export {
  isSensitiveEnvKey,
  isExecutionControlEnvKey,
  stripSensitiveEnv,
  sanitizeCallerEnv,
} from './sensitiveEnv';

// 2026-10-28（内核外移）：输出护栏注册表随 outputGuard 下放到本模块；chat 侧
// 经模块桶取用（裸导入 = 公开 API），避免直连子路径。
export { getOutputGuardRegistry, runOutputGuards } from './outputGuardRegistry';
