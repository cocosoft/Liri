/**
 * IntelligentKeybindingsAnalyzer 分析结果/配置与内部形态类型（P2 切片 14 / issue #1542 自 IntelligentKeybindingsAnalyzer.ts 抽出）
 */
import type {
  KeybindingUsageStatistics,
  KeybindingPerformanceMetrics,
  KeybindingPatternAnalysis,
} from './EnhancedKeybindingsManager.js';
// 以下类型仅在分析器结构中使用
export interface UsagePatternAnalysis {
  temporalPatterns: string[];
  contextualPatterns: string[];
  sequentialPatterns: string[];
  patternStrength: number;
}

export interface UserBehaviorAnalysis {
  userHabits: string[];
  behaviorConsistency: number;
  adaptationRate: number;
  learningProgress: number;
}

export interface ContextAnalysis {
  contextUsage: Record<string, number>;
  contextEffectiveness: number;
  contextOptimization: number;
}

export interface LearningEfficiencyAnalysis {
  learningEfficiency: number;
}

export interface MemoryEfficiencyAnalysis {
  cognitiveEfficiency: number;
}

export interface CognitiveEfficiencyAnalysis {
  cognitiveEfficiency: number;
}

export interface ExecutionPerformanceAnalysis {
  executionReliability: number;
}

export interface ReliabilityAnalysis {
  reliabilityScore: number;
}

export interface StabilityAnalysis {
  overallStability: number;
}

export type UsageDistribution = Record<string, unknown>;
export type ConflictTypeDistribution = Record<string, unknown>;

export interface ConflictImpactAnalysis {
  userImpact: number;
  systemImpact: number;
  productivityImpact: number;
}

export interface ConflictResolutionAnalysis {
  resolutionEffectiveness: number;
}

export interface ConflictPreventionAnalysis {
  preventionEffectiveness: number;
}

export interface HabitAnalysis {
  habitEfficiency: number;
}

export interface CustomizationAnalysis {
  customizationEfficiency: number;
}

export interface AdaptationAnalysis {
  adaptationEfficiency: number;
}

export interface EfficiencyPatternAnalysis {
  patternStrength: number;
}

export interface ConflictPatternAnalysis {
  patternStrength: number;
}

export interface PersonalizationPatternAnalysis {
  patternStrength: number;
}

/**
 * 快捷键分析结果
 */
export interface KeybindingAnalysisResult {
  /** 快捷键ID */
  bindingId: string;

  /** 总体评分（0-100） */
  overallScore: number;

  /** 效率评分（0-100） */
  efficiencyScore: number;

  /** 可用性评分（0-100） */
  usabilityScore: number;

  /** 性能评分（0-100） */
  performanceScore: number;

  /** 满意度评分（0-100） */
  satisfactionScore: number;

  /** 冲突评分（0-100） */
  conflictScore: number;

  /** 分析时间 */
  analyzedAt: Date;

  /** 分析详情 */
  details: KeybindingAnalysisDetails;

  /** 优化建议 */
  recommendations: KeybindingOptimizationRecommendation[];

  /** 风险提示 */
  riskWarnings: KeybindingRiskWarning[];
}

/**
 * 快捷键分析详情
 */
export interface KeybindingAnalysisDetails {
  /** 使用分析 */
  usage: UsageAnalysis;

  /** 效率分析 */
  efficiency: EfficiencyAnalysis;

  /** 性能分析 */
  performance: PerformanceAnalysis;

  /** 冲突分析 */
  conflicts: ConflictAnalysis;

  /** 个性化分析 */
  personalization: PersonalizationAnalysis;

  /** 模式分析 */
  patterns: PatternAnalysis;
}

/**
 * 使用分析
 */
export interface UsageAnalysis {
  /** 使用频率分析 */
  frequency: FrequencyAnalysis;

  /** 使用模式分析 */
  patterns: UsagePatternAnalysis;

  /** 用户行为分析 */
  behavior: UserBehaviorAnalysis;

  /** 上下文分析 */
  context: ContextAnalysis;
}

/**
 * 效率分析
 */
export interface EfficiencyAnalysis {
  /** 执行效率分析 */
  execution: ExecutionEfficiencyAnalysis;

  /** 学习效率分析 */
  learning: LearningEfficiencyAnalysis;

  /** 记忆效率分析 */
  memory: MemoryEfficiencyAnalysis;

  /** 认知效率分析 */
  cognitive: CognitiveEfficiencyAnalysis;
}

/**
 * 性能分析
 */
export interface PerformanceAnalysis {
  /** 响应性能分析 */
  response: ResponsePerformanceAnalysis;

  /** 执行性能分析 */
  execution: ExecutionPerformanceAnalysis;

  /** 可靠性分析 */
  reliability: ReliabilityAnalysis;

  /** 稳定性分析 */
  stability: StabilityAnalysis;
}

/**
 * 冲突分析
 */
export interface ConflictAnalysis {
  /** 冲突检测分析 */
  detection: ConflictDetectionAnalysis;

  /** 冲突影响分析 */
  impact: ConflictImpactAnalysis;

  /** 冲突解决分析 */
  resolution: ConflictResolutionAnalysis;

  /** 冲突预防分析 */
  prevention: ConflictPreventionAnalysis;
}

/**
 * 个性化分析
 */
export interface PersonalizationAnalysis {
  /** 用户偏好分析 */
  preferences: UserPreferenceAnalysis;

  /** 习惯分析 */
  habits: HabitAnalysis;

  /** 定制化分析 */
  customization: CustomizationAnalysis;

  /** 适应性分析 */
  adaptation: AdaptationAnalysis;
}

/**
 * 模式分析
 */
export interface PatternAnalysis {
  /** 使用模式分析 */
  usage: UsagePatternAnalysis;

  /** 效率模式分析 */
  efficiency: EfficiencyPatternAnalysis;

  /** 冲突模式分析 */
  conflict: ConflictPatternAnalysis;

  /** 个性化模式分析 */
  personalization: PersonalizationPatternAnalysis;
}

/**
 * 使用频率分析
 */
export interface FrequencyAnalysis {
  /** 平均使用频率 */
  averageFrequency: number;

  /** 使用峰值 */
  peakUsage: number;

  /** 使用趋势 */
  usageTrend: 'increasing' | 'stable' | 'decreasing';

  /** 使用分布 */
  usageDistribution: UsageDistribution;
}

/**
 * 执行效率分析
 */
export interface ExecutionEfficiencyAnalysis {
  /** 执行时间 */
  executionTime: number;

  /** 执行成功率 */
  successRate: number;

  /** 错误率 */
  errorRate: number;

  /** 效率评分 */
  efficiencyScore: number;
}

/**
 * 响应性能分析
 */
export interface ResponsePerformanceAnalysis {
  /** 平均响应时间 */
  averageResponseTime: number;

  /** 响应一致性 */
  responseConsistency: number;

  /** 响应稳定性 */
  responseStability: number;

  /** 性能评分 */
  performanceScore: number;
}

/**
 * 冲突检测分析
 */
export interface ConflictDetectionAnalysis {
  /** 冲突数量 */
  conflictCount: number;

  /** 冲突类型分布 */
  conflictTypeDistribution: ConflictTypeDistribution;

  /** 检测准确率 */
  detectionAccuracy: number;

  /** 检测及时性 */
  detectionTimeliness: number;
}

/**
 * 用户偏好分析
 */
export interface UserPreferenceAnalysis {
  /** 偏好强度 */
  preferenceStrength: number;

  /** 偏好稳定性 */
  preferenceStability: number;

  /** 偏好一致性 */
  preferenceConsistency: number;

  /** 个性化评分 */
  personalizationScore: number;
}

/**
 * 快捷键优化建议
 */
export interface KeybindingOptimizationRecommendation {
  /** 建议ID */
  id: string;

  /** 建议类型 */
  type:
    | 'efficiency'
    | 'usability'
    | 'performance'
    | 'conflict'
    | 'personalization';

  /** 建议标题 */
  title: string;

  /** 建议描述 */
  description: string;

  /** 优先级 */
  priority: 'low' | 'medium' | 'high' | 'critical';

  /** 实施难度 */
  difficulty: 'easy' | 'medium' | 'hard';

  /** 预期效果 */
  expectedImpact: 'minor' | 'moderate' | 'major';

  /** 实施步骤 */
  implementationSteps: string[];
}

/**
 * 快捷键风险提示
 */
export interface KeybindingRiskWarning {
  /** 风险ID */
  id: string;

  /** 风险类型 */
  type: 'conflict' | 'performance' | 'usability' | 'security' | 'accessibility';

  /** 风险标题 */
  title: string;

  /** 风险描述 */
  description: string;

  /** 风险等级 */
  level: 'low' | 'medium' | 'high' | 'critical';

  /** 影响范围 */
  impactScope: 'user' | 'context' | 'system';

  /** 缓解措施 */
  mitigationMeasures: string[];
}

/**
 * 智能快捷键分析器配置
 */
export interface IntelligentKeybindingsAnalyzerConfig {
  /** 启用深度分析 */
  enableDeepAnalysis: boolean;

  /** 启用模式识别 */
  enablePatternRecognition: boolean;

  /** 启用预测分析 */
  enablePredictiveAnalysis: boolean;

  /** 启用趋势分析 */
  enableTrendAnalysis: boolean;

  /** 分析深度 */
  analysisDepth: 'basic' | 'standard' | 'advanced' | 'expert';

  /** 缓存大小 */
  cacheSize: number;

  /** 分析超时时间（毫秒） */
  analysisTimeout: number;
}
