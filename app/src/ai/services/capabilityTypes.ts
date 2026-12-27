/**
 * CapabilityService 公开枚举/类型（P2 切片 18 / issue #1571 自 CapabilityService.ts 抽出）
 */
/**
 * 能力分类
 */
export enum CapabilityCategory {
  CORE = 'core',
  VISION = 'vision',
  MEDIA = 'media',
  TOOLS = 'tools',
  SPECIAL = 'special',
}

/** 能力表 / 任务能力映射表名（单一事实源） */
export const CAPABILITIES_TABLE = 'model_capabilities';
export const TASK_MAPPINGS_TABLE = 'task_capability_mappings';

/**
 * 分类的**显示顺序**（唯一真源：顺序 = 数组下标 + 1；不在其中 ⇒ 落 99）。
 *
 * 2026-10-16（台账 `CAPS-CATEGORY-SINGLE-SOURCE`）收敛三处同名声明为一处：
 * ① 本文件原有一个独立的 `Record<string, number>` 顺序表 —— 与上面的枚举**并列**声明同一事实
 *    （枚举说「有哪些分类」、表说「谁在前」）；
 * ② `capabilities.default.yaml` 的 `categories:` 块是**第三处**（key + labelKey + sortOrder），
 *    但**零运行时消费者**（`refreshCache()` 的分类是从能力的 `category` 值去重派生、排序读本表）
 *    ⇒ 已删除该块（删除依据见台账 CD01–CD04 取证）。
 *
 * 为什么顺序留在**代码**而不是 YAML：打包产物**不含** `app/src/ai/config/capabilities.default.yaml`
 * （`copy-seed-data.ts` 不复制它；`mergeYamlToDatabase()` 读不到时按既有约定静默降级）
 * ⇒ 若把顺序交给 YAML，分发包里的分类顺序会静默退化。分类属**结构性 taxonomy**，随代码走。
 */
export const CATEGORY_ORDER: readonly CapabilityCategory[] = [
  CapabilityCategory.CORE,
  CapabilityCategory.VISION,
  CapabilityCategory.MEDIA,
  CapabilityCategory.TOOLS,
  CapabilityCategory.SPECIAL,
];

/**
 * 能力定义接口
 */
export interface ModelCapabilityDefinition {
  /** 能力唯一标识 */
  key: string;
  /** 能力分类 */
  category: CapabilityCategory;
  /** 显示名称（国际化 key） */
  labelKey: string;
  /** 描述（国际化 key） */
  descriptionKey: string;
  /** 显示名称 fallback */
  labelFallback: string;
  /** 描述 fallback */
  descriptionFallback: string;
  /** 是否为默认能力 */
  isDefault: boolean;
  /** 是否启用 */
  enabled: boolean;
  /** 关联的任务类型 */
  taskTypes: string[];
  /** 排序权重 */
  sortOrder: number;
  /** 引入版本 */
  sinceVersion?: string;
  /** 废弃版本 */
  deprecatedSince?: string;
  /** 依赖的其他能力 */
  dependencies: string[];
  /** 乐观锁版本号 */
  version: number;
}

/**
 * 分类定义接口
 */
export interface CapabilityCategoryDefinition {
  key: string;
  labelKey: string;
  sortOrder: number;
}

/**
 * 任务-能力映射定义
 */
export interface TaskCapabilityMapping {
  taskType: string;
  /** AND 语义：必须全部满足 */
  requiredCapabilities: string[];
  /** OR 语义：至少满足其中一个 */
  optionalCapabilities: string[];
  sortOrder: number;
}

/**
 * 验证问题
 */
export interface ValidationIssue {
  type: string;
  taskType?: string;
  modelId?: string;
  capability?: string;
  dependency?: string;
  requiredCapability?: string[];
  optionalCapabilities?: string[];
  message: string;
}
