/**
 * 运行时配置注册表类型与默认优先级（从 runtimeConfigRegistry.ts 拆分）。
 */

export type RuntimeConfigValueType = 'string' | 'number' | 'boolean' | 'enum';

export interface RuntimeConfigKeyDefinition {
  /** 逻辑 key（唯一） */
  key: string;
  /** 责任域（模块名，不写个人） */
  owner: string;
  /** 类型 */
  type: RuntimeConfigValueType;
  /** 默认值（未配置时使用） */
  defaultValue: string | number | boolean;
  /** 对应环境变量名 */
  envVar: string;
  /** enum 合法取值（`type==='enum'` 时必填） */
  enumValues?: readonly string[];
  /** 原始 env 字符串 → enum 值的映射（用于 true/false 等历史语义归一） */
  envValueMap?: Readonly<Record<string, string>>;
  /** number 约束 */
  integer?: boolean;
  min?: number;
  max?: number;
  /** 是否支持热更新（当前仅声明元数据） */
  hotReload: boolean;
  /** 是否敏感（值为凭据；快照/日志脱敏） */
  secret: boolean;
  /** 读取优先级（固定顺序，供诊断展示） */
  precedence: readonly ['override', 'env', 'default'];
  /** 一句话说明 */
  description: string;
}

export const DEFAULT_PRECEDENCE: readonly ['override', 'env', 'default'] = [
  'override',
  'env',
  'default',
];
