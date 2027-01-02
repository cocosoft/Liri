/**
 * 应用启动状态管理
 * 负责管理应用启动过程中的状态和初始化
 * * 会话ID相关类型和函数已移至 core/state/types.ts，
 * 此处保留导出以保持向后兼容
 */

import { profileCheckpoint } from '@openliri/infra/performance/StartupProfiler';
import { generateSystemSessionId } from '@openliri/infra/system/state/index';
import type { SessionId } from '@openliri/infra/system/state/index';
import { getRuntimeConfig, configManager } from '@openliri/infra/config';
export type { SessionId };
export { generateSystemSessionId };

// 2026-10-01 D-160（`R00-001`）：本文件原有的「慢操作记录」存储（`SlowOperation` /
// `slowOperations` / `addSlowOperation` / `getSlowOperations` / `clearSlowOperations`）
// 已**物理归位**至 `performance/SlowOperationStore.ts`。原因：该数据属性能域（infra），
// 却寄存在入口层 ⇒ `performance`(infra) 必须反向依赖 entry，构成 `performance -> bootstrap`
// 倒挂（2 处：`SlowOperations` 写 / `PerformanceReporter` 读）。

/**
 * 应用启动状态
 */
export interface AppStartupState {
  configInitialized: boolean;
  analyticsInitialized: boolean;
  authInitialized: boolean;
  pluginsInitialized: boolean;
  skillsInitialized: boolean;
  startTime: number;
  phase: 'initializing' | 'initialized' | 'running' | 'error';
  error?: string;

  originalCwd: string;
  projectRoot: string;
  cwd: string;
  sessionId: SessionId;
  parentSessionId: SessionId | undefined;
  isInteractive: boolean;
  clientType: string;
  sessionSource: string | undefined;
  flagSettingsPath: string | undefined;
  flagSettingsInline: Record<string, unknown> | null;
  allowedSettingSources: string[];
  totalCostUSD: number;
  totalAPIDuration: number;
  totalToolDuration: number;
  lastInteractionTime: number;
  sessionTrustAccepted: boolean;
  sessionPersistenceDisabled: boolean;
  isRemoteMode: boolean;
  mainThreadAgentType: string | undefined;
}

let startupState: AppStartupState | undefined;

/**
 * 创建初始启动状态（惰性执行）
 * 避免模块加载时立即访问 configManager 触发 TDZ（循环导入）
 */
function createInitialStartupState(): AppStartupState {
  return {
    configInitialized: false,
    analyticsInitialized: false,
    authInitialized: false,
    pluginsInitialized: false,
    skillsInitialized: false,
    startTime: Date.now(),
    phase: 'initializing',

    // P3（2026-12-05）：这里的 cwd 是**应用项目根（L1）**，不是会话工具 cwd；
    // 工具实际执行目录由 `ToolUseContext.options.cwd`（会话工作区）决定，勿混用。
    originalCwd: getRuntimeConfig<string>('paths.projectDir') || process.cwd(),
    projectRoot: getRuntimeConfig<string>('paths.projectDir') || process.cwd(),
    cwd: getRuntimeConfig<string>('paths.projectDir') || process.cwd(),
    sessionId: generateSystemSessionId(),
    parentSessionId: undefined,
    isInteractive: true,
    clientType: 'cli',
    sessionSource: undefined,
    flagSettingsPath: undefined,
    flagSettingsInline: null,
    allowedSettingSources: ['userSettings', 'projectSettings', 'localSettings'],
    totalCostUSD: 0,
    totalAPIDuration: 0,
    totalToolDuration: 0,
    lastInteractionTime: Date.now(),
    sessionTrustAccepted: false,
    sessionPersistenceDisabled: false,
    isRemoteMode: false,
    mainThreadAgentType: undefined,
  };
}

/** 确保启动状态已初始化（首次访问时惰性创建） */
function ensureStartupState(): AppStartupState {
  if (!startupState) {
    startupState = createInitialStartupState();
  }
  return startupState;
}

/**
 * 获取启动状态
 */
export function getStartupState(): AppStartupState {
  return { ...ensureStartupState() };
}

/**
 * 更新启动状态
 */
export function updateStartupState(updates: Partial<AppStartupState>): void {
  const current = ensureStartupState();
  startupState = { ...current, ...updates };
  profileCheckpoint(`startup_state_${ensureStartupState().phase}`);
}

/**
 * 获取原始工作目录
 */
export function getOriginalCwd(): string {
  return ensureStartupState().originalCwd;
}

/**
 * 获取项目根目录
 */
export function getProjectRoot(): string {
  return ensureStartupState().projectRoot;
}

/**
 * 设置项目根目录
 */
export function setProjectRoot(root: string): void {
  updateStartupState({ projectRoot: root });
}

/**
 * 获取当前工作目录
 */
export function getCwd(): string {
  return ensureStartupState().cwd;
}

/**
 * 设置当前工作目录
 */
export function setCwd(cwd: string): void {
  updateStartupState({ cwd });
}

/**
 * 获取会话ID
 */
export function getSessionId(): SessionId {
  return ensureStartupState().sessionId;
}

/**
 * 获取父会话ID
 */
export function getParentSessionId(): SessionId | undefined {
  return ensureStartupState().parentSessionId;
}

/**
 * 设置父会话ID
 */
export function setParentSessionId(parentId: SessionId | undefined): void {
  updateStartupState({ parentSessionId: parentId });
}

/**
 * 获取标志设置路径
 */
export function getFlagSettingsPath(): string | undefined {
  return ensureStartupState().flagSettingsPath;
}

/**
 * 获取标志设置内联内容
 */
export function getFlagSettingsInline(): Record<string, unknown> | null {
  return ensureStartupState().flagSettingsInline;
}

/**
 * 获取允许的设置源
 */
export function getAllowedSettingSources(): string[] {
  return ensureStartupState().allowedSettingSources;
}

/**
 * 检查是否使用Cowork插件
 */
export function getUseCoworkPlugins(): boolean {
  return ensureStartupState().clientType === 'cowork';
}

/**
 * 增加API成本
 */
export function addCostUSD(cost: number): void {
  const state = ensureStartupState();
  state.totalCostUSD += cost;
  state.lastInteractionTime = Date.now();
}

/**
 * 增加API持续时间
 */
export function addAPIDuration(duration: number): void {
  ensureStartupState().totalAPIDuration += duration;
}

/**
 * 增加工具持续时间
 */
export function addToolDuration(duration: number): void {
  ensureStartupState().totalToolDuration += duration;
}

/**
 * 标记配置已初始化
 */
export function markConfigInitialized(): void {
  updateStartupState({ configInitialized: true });
  profileCheckpoint('config_initialized');
}

/**
 * 标记分析系统已初始化
 */
export function markAnalyticsInitialized(): void {
  updateStartupState({ analyticsInitialized: true });
  profileCheckpoint('analytics_initialized');
}

/**
 * 标记认证已初始化
 */
export function markAuthInitialized(): void {
  updateStartupState({ authInitialized: true });
  profileCheckpoint('auth_initialized');
}

/**
 * 标记插件系统已初始化
 */
export function markPluginsInitialized(): void {
  updateStartupState({ pluginsInitialized: true });
  profileCheckpoint('plugins_initialized');
}

/**
 * 标记技能系统已初始化
 */
export function markSkillsInitialized(): void {
  updateStartupState({ skillsInitialized: true });
  profileCheckpoint('skills_initialized');
}

/**
 * 标记启动完成
 */
export function markStartupComplete(): void {
  updateStartupState({ phase: 'initialized' });
  profileCheckpoint('startup_complete');
}

/**
 * 标记应用运行中
 */
export function markAppRunning(): void {
  updateStartupState({ phase: 'running' });
  profileCheckpoint('app_running');
}

/**
 * 标记启动错误
 */
export function markStartupError(error: string): void {
  updateStartupState({ phase: 'error', error });
  profileCheckpoint('startup_error');
}

/**
 * 重置启动状态
 */
export function resetStartupState(): void {
  startupState = createInitialStartupState();
  profileCheckpoint('startup_state_reset');
}

// 慢操作记录存储已归位 `performance/SlowOperationStore.ts`（D-160，见本文件头注）。
