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
 * 技能系统索引文件
 */

// 统一类型定义
export * from './types/index.js';

// SkillRegistry（事件化运行时）
export { SkillRegistry } from './SkillRegistry.js';
export type { RegistryEvent, RegistryEventHandler } from './SkillRegistry.js';

// 抽象基类
export { SkillLoader as SkillLoaderBase } from './loaders/SkillLoader.js';
export type { SkillProvider, SkillCandidate } from './loaders/SkillProvider.js';
export {
  PROVIDER_RANK,
  toCandidates,
  collectSkillsFromProviders,
} from './loaders/SkillProvider.js';

// 具体 Loader 实现
export { BundledSkillLoader } from './loaders/sources/BundledSkillLoader.js';
export { FileSkillLoader } from './loaders/sources/FileSkillLoader.js';
export { MCPSkillLoader } from './loaders/sources/MCPSkillLoader.js';
export { PluginSkillLoader } from './loaders/sources/PluginSkillLoader.js';
export type { FileSkillLoaderConfig } from './loaders/sources/FileSkillLoader.js';

// 第三方适配器体系
export type { ThirdPartySkillAdapter } from './loaders/adapter/ThirdPartySkillAdapter.js';
export type { ThirdPartySkillSearchResult } from './loaders/adapter/ThirdPartySkillAdapter.js';
export {
  ThirdPartyAdapterRegistry,
  thirdPartyAdapterRegistry,
} from './loaders/adapter/ThirdPartyAdapterRegistry.js';
export { AggregatedSkillSearch } from './loaders/adapter/AggregatedSkillSearch.js';
export type { AggregatedSearchItem } from './loaders/adapter/AggregatedSkillSearch.js';

export {
  SkillPreprocessor,
  getSkillPreprocessor,
  resetSkillPreprocessor,
} from './SkillPreprocessor';
export type { PreprocessOptions } from './SkillPreprocessor';
export { DEFAULT_PREPROCESS_OPTIONS } from './SkillPreprocessor';
export {
  SkillConditionMatcher,
  createDefaultConditionContext,
} from './SkillConditionMatcher';
export type { ConditionContext } from './SkillConditionMatcher';
export {
  SkillCurator,
  getSkillCurator,
  resetSkillCurator,
} from './SkillCurator';
export type {
  CuratorAction,
  SkillCurationState,
  CuratorActionRecord,
  CuratorConfig,
} from './SkillCurator';
export { DEFAULT_CURATOR_CONFIG } from './SkillCurator';
export { SkillHub, getSkillHub, resetSkillHub } from './SkillHub';
export type { SkillHubEntry, SkillHubSearchFilter } from './SkillHub';
export {
  SkillUsageTracker,
  getSkillUsageTracker,
  resetSkillUsageTracker,
} from './SkillUsageTracker';
export type { SkillUsageRecord, SkillUsageSummary } from './SkillUsageTracker';
export {
  SkillProvenanceTracker,
  skillProvenanceTracker,
  getSkillProvenanceTracker,
} from './SkillProvenanceTracker';
export type {
  SkillProvenanceEntry,
  ProvenanceSource,
} from './SkillProvenanceTracker';

// 持久化层
export { SkillDB, getSkillDB } from './persistence/index.js';

// 全局单例（惰性 Proxy：SkillRegistry / SkillInjectionService）
export { skillRegistry, skillInjectionService } from './skillSingletons.js';
export { setSkillVisibilityFilter } from './services/SkillInjectionService.js';
// 内置/用户技能装配与热重载（技能安装、HTTP 导入写盘后共用同一条刷新链）
export {
  initBuiltinSkills,
  reloadUserSkills,
  type UserSkillsReloadStats,
} from './BuiltinSkillBootstrap.js';
export {
  loadBuiltinEnabled,
  persistBuiltinEnabled,
  builtinEnabledFilePath,
} from './BuiltinEnabledStore.js';
// 用户技能安装（校验 → 写盘 → 热重载，供 skill(op=install) 调用）
export {
  installSkill,
  type SkillInstallInput,
  type SkillInstallResult,
} from './SkillInstaller.js';
// U-21（D-3-c 批次⑥，2026-10-17）：services/cli 子入口入桶（原仅叶子直连）
export {
  skillUsageTracker,
  summarizeSkillUsage,
  type SkillUsageStats,
  type SkillQualitySummary,
} from './services/SkillUsageTracker.js';
export {
  analyzeSkillSessionQuality,
  readSkillRunName,
  type SkillQualityEvent,
  type SkillInvocationQuality,
  type SkillAggregateQuality,
  type SkillSessionQuality,
} from './services/SkillQualityAnalyzer.js';
export {
  loadExecutableSkillPacks,
  parseExecutableSkillPack,
  type ExecutableSkillPack,
  type ExecutableSkillPackIssue,
  type ExecutableSkillPacksResult,
} from './loaders/executable/ExecutableSkillPackLoader.js';
export { registerSkillsCommands } from './cli/skills.js';
