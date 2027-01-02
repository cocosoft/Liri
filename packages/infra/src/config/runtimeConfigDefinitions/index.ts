/**
 * 运行时配置注册表定义汇总（单一事实源）。
 */
import type { RuntimeConfigKeyDefinition } from '../runtimeConfigTypes.js';
import { RUNTIME_CONFIG_DEFINITIONS_PART1 } from './part1.js';
import { RUNTIME_CONFIG_DEFINITIONS_PART2 } from './part2.js';
import { RUNTIME_CONFIG_DEFINITIONS_PART3 } from './part3.js';
import { RUNTIME_CONFIG_DEFINITIONS_PART4 } from './part4.js';

/** 已登记运行时配置 key（唯一事实源） */
export const RUNTIME_CONFIG_DEFINITIONS: readonly RuntimeConfigKeyDefinition[] = [
  ...RUNTIME_CONFIG_DEFINITIONS_PART1,
  ...RUNTIME_CONFIG_DEFINITIONS_PART2,
  ...RUNTIME_CONFIG_DEFINITIONS_PART3,
  ...RUNTIME_CONFIG_DEFINITIONS_PART4,
];
