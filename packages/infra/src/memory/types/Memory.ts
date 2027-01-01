// C1（2026-10-09）：记忆 id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { MemoryType } from './MemoryType';
import { MemoryMetadata } from './MemoryMetadata';

/**
 * 记忆检索运行模式 / 降级诊断（#2803）。
 * `standard` = 正常路径；`keyword-only` = 语义向量不可用降级关键词；
 * `top-k-fallback` = LLM 精选失败降级 top-K。
 */
export type MemorySearchMode = 'standard' | 'keyword-only' | 'top-k-fallback';

export interface MemorySearchDiagnostics {
  degraded: boolean;
  mode: MemorySearchMode;
  reasons: string[];
}

/**
 * 记忆接口
 */
export interface Memory {
  /**
   * 记忆唯一标识符
   */
  id: string;

  /**
   * 记忆内容
   */
  content: string;

  /**
   * 记忆元数据
   */
  metadata: MemoryMetadata;

  /**
   * 记忆创建时间
   */
  createdAt: Date;

  /**
   * 记忆更新时间
   */
  updatedAt: Date;
}

/**
 * 记忆统计信息
 */
export interface MemoryStats {
  /**
   * 记忆总数
   */
  total: number;

  /**
   * 按类型统计的记忆数量
   * （2026-09-02，D-P1）枚举键必填 + string 索引可选：自定义注册类型
   * （registerMemoryType，如 session_summary）可计入，类型层面不再写死枚举键。
   */
  byType: { [K in MemoryType]: number } & Record<string, number | undefined>;

  /**
   * 最近创建的记忆数量
   */
  recent: number;

  /**
   * 记忆总大小（字节）
   */
  totalSize: number;
}

/**
 * 创建记忆
 * @param data 记忆数据
 * @returns 记忆实例
 */
export function createMemory(
  data: Omit<Memory, 'id' | 'createdAt' | 'updatedAt'>
): Memory {
  const now = new Date();
  return {
    id: `memory_${Date.now()}_${randomIdSuffix(9)}`,
    content: data.content,
    metadata: data.metadata,
    createdAt: now,
    updatedAt: now,
  };
}
