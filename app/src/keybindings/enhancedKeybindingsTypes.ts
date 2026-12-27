/**
 * EnhancedKeybindingsManager 公开接口类型（P2 切片 14 / issue #1542 自 EnhancedKeybindingsManager.ts 抽出）
 */
import type {
  KeybindingContextName,
  ParsedBinding,
  KeybindingWarning,
} from './types.js';
/**
 * 快捷键使用统计
 */
export interface KeybindingUsageStatistics {
  /** 快捷键ID */
  bindingId: string;

  /** 快捷键动作 */
  action: string;

  /** 上下文 */
  context: KeybindingContextName;

  /** 使用次数 */
  usageCount: number;

  /** 最近使用时间 */
  lastUsed: Date;

  /** 平均使用频率（次/天） */
  averageFrequency: number;

  /** 使用趋势 */
  usageTrend: 'increasing' | 'stable' | 'decreasing';

  /** 用户满意度评分（0-5） */
  userRating: number;

  /** 错误使用次数 */
  errorCount: number;

  /** 成功率（%） */
  successRate: number;
}

/**
 * 快捷键冲突检测
 */
export interface KeybindingConflict {
  /** 冲突ID */
  conflictId: string;

  /** 冲突类型 */
  conflictType: 'exact' | 'partial' | 'context' | 'priority';

  /** 冲突描述 */
  description: string;

  /** 冲突的快捷键列表 */
  conflictingBindings: string[];

  /** 冲突严重程度 */
  severity: 'low' | 'medium' | 'high' | 'critical';

  /** 影响范围 */
  impactScope: 'user' | 'context' | 'global';

  /** 解决建议 */
  resolutionSuggestions: string[];

  /** 是否已解决 */
  resolved: boolean;
}

/**
 * 快捷键效率分析
 */
export interface KeybindingEfficiencyAnalysis {
  /** 快捷键ID */
  bindingId: string;

  /** 效率评分（0-100） */
  efficiencyScore: number;

  /** 易用性评分（0-100） */
  usabilityScore: number;

  /** 记忆难度 */
  memorizationDifficulty: 'easy' | 'medium' | 'hard';

  /** 执行时间（毫秒） */
  executionTime: number;

  /** 错误率（%） */
  errorRate: number;

  /** 学习曲线 */
  learningCurve: 'flat' | 'moderate' | 'steep';

  /** 优化建议 */
  optimizationSuggestions: string[];
}

/**
 * 快捷键个性化推荐
 */
export interface KeybindingPersonalizationRecommendation {
  /** 推荐ID */
  recommendationId: string;

  /** 推荐类型 */
  recommendationType:
    | 'efficiency'
    | 'usability'
    | 'customization'
    | 'optimization';

  /** 推荐标题 */
  title: string;

  /** 推荐描述 */
  description: string;

  /** 优先级 */
  priority: 'low' | 'medium' | 'high' | 'critical';

  /** 实施难度 */
  implementationDifficulty: 'easy' | 'medium' | 'hard';

  /** 预期效果 */
  expectedImpact: 'minor' | 'moderate' | 'major';

  /** 实施步骤 */
  implementationSteps: string[];

  /** 预期收益 */
  expectedBenefits: string[];
}

/**
 * 快捷键性能指标
 */
export interface KeybindingPerformanceMetrics {
  /** 快捷键ID */
  bindingId: string;

  /** 响应时间（毫秒） */
  responseTime: number;

  /** 执行成功率（%） */
  executionSuccessRate: number;

  /** 用户满意度（0-100） */
  userSatisfaction: number;

  /** 使用频率（次/天） */
  usageFrequency: number;

  /** 错误率（%） */
  errorRate: number;

  /** 性能评分（0-100） */
  performanceScore: number;

  /** 最后更新时间 */
  lastUpdated: Date;
}

/**
 * 快捷键模式分析
 */
export interface KeybindingPatternAnalysis {
  /** 分析周期 */
  analysisPeriod: 'daily' | 'weekly' | 'monthly';

  /** 使用模式 */
  usagePatterns: UsagePattern[];

  /** 效率模式 */
  efficiencyPatterns: EfficiencyPattern[];

  /** 冲突模式 */
  conflictPatterns: ConflictPattern[];

  /** 个性化模式 */
  personalizationPatterns: PersonalizationPattern[];
}

/**
 * 使用模式
 */
export interface UsagePattern {
  /** 模式ID */
  patternId: string;

  /** 模式类型 */
  patternType: 'frequent' | 'sequential' | 'contextual' | 'temporal';

  /** 模式描述 */
  description: string;

  /** 模式强度 */
  strength: number;

  /** 置信度 */
  confidence: number;

  /** 优化机会 */
  optimizationOpportunities: string[];
}

/**
 * 效率模式
 */
export interface EfficiencyPattern {
  /** 模式ID */
  patternId: string;

  /** 效率类型 */
  efficiencyType: 'high' | 'medium' | 'low';

  /** 模式描述 */
  description: string;

  /** 平均效率 */
  averageEfficiency: number;

  /** 改进建议 */
  improvementSuggestions: string[];
}

/**
 * 冲突模式
 */
export interface ConflictPattern {
  /** 模式ID */
  patternId: string;

  /** 冲突类型 */
  conflictType: 'common' | 'recurring' | 'systemic';

  /** 模式描述 */
  description: string;

  /** 冲突频率 */
  conflictFrequency: number;

  /** 解决策略 */
  resolutionStrategies: string[];
}

/**
 * 个性化模式
 */
export interface PersonalizationPattern {
  /** 模式ID */
  patternId: string;

  /** 个性化类型 */
  personalizationType: 'preference' | 'habit' | 'efficiency' | 'accessibility';

  /** 模式描述 */
  description: string;

  /** 个性化强度 */
  personalizationStrength: number;

  /** 推荐设置 */
  recommendedSettings: string[];
}

/**
 * 增强快捷键管理器配置
 */
export interface EnhancedKeybindingsManagerConfig {
  /** 启用使用统计 */
  enableUsageStatistics: boolean;

  /** 启用冲突检测 */
  enableConflictDetection: boolean;

  /** 启用效率分析 */
  enableEfficiencyAnalysis: boolean;

  /** 启用个性化推荐 */
  enablePersonalization: boolean;

  /** 启用模式分析 */
  enablePatternAnalysis: boolean;

  /** 统计收集间隔（毫秒） */
  statisticsCollectionInterval: number;

  /** 冲突检测间隔（毫秒） */
  conflictDetectionInterval: number;

  /** 模式分析间隔（毫秒） */
  patternAnalysisInterval: number;

  /** 最大快捷键数量 */
  maxKeybindings: number;

  /** 缓存大小 */
  cacheSize: number;
}
