/**
 * 记忆冲突检测器
 * 检测记忆之间的信息冲突，如相同主题的不同描述
 */

import type { Memory } from '../types/Memory';

/**
 * 冲突类型
 */
export type ConflictType =
  | 'fact_value' // 事实值矛盾（如"年龄30" vs "年龄25"）
  | 'negation' // 肯定与否定冲突（如"是A" vs "不是A"）
  | 'relation' // 关系矛盾（如"属于X组" vs "属于Y组"）
  | 'temporal'; // 时间矛盾（如"创建于2024" vs "创建于2023"）

/**
 * 冲突检测结果
 */
export interface ConflictResult {
  memoryIdA: string;
  memoryIdB: string;
  conflictType: ConflictType;
  subject: string;
  valueA: string;
  valueB: string;
  confidence: number;
  description: string;
}

/**
 * 冲突检测配置
 */
export interface ConflictDetectionConfig {
  minContentLength: number;
  enabled: boolean;
}

const DEFAULT_CONFIG: ConflictDetectionConfig = {
  minContentLength: 10,
  enabled: true,
};

/**
 * 分片让出的默认比较数（D3）。
 *
 * 与 `MemoryConsolidator` 的 `DEFAULT_DEDUP_CHUNK_PAIRS` **同量级** ——
 * 空闲维护用，单次同步块保持毫秒级，不冻结事件循环。
 */
const DEFAULT_CONFLICT_CHUNK_PAIRS = 5000;

/**
 * 主语/宾语词元（Unicode 感知，issue #100）。
 *
 * 旧实现用 `\b\w+` 只匹配 ASCII 单词，中文主语（如「用户 是 前端开发者」）完全
 * 抽不出事实；这里改用 Unicode 属性转义，ASCII 与中文均能作为主语/宾语。
 */
const WORD_TOKEN = String.raw`[\p{L}\p{N}_]+`;

const FACT_PATTERNS = [
  new RegExp(
    String.raw`(?:^|[^\p{L}\p{N}_])(${WORD_TOKEN})\s*(?:是|为|叫|属于|位于|来自|拥有|包含)\s*(${WORD_TOKEN})`,
    'gu'
  ),
  new RegExp(
    String.raw`(?:^|[^\p{L}\p{N}_])(${WORD_TOKEN})\s+(?:is|was|are|were|has|have|belongs? to|located in|comes? from)\s+(${WORD_TOKEN})`,
    'giu'
  ),
];

/**
 * 否定词模式（无 `g` 标志，issue #100）。
 *
 * 原实现带 `g` 并复用同一常量正则调用 `test()` ⇒ `lastIndex` 在多次调用之间累积，
 * 后续记忆可能漏判否定；去掉 `g` 后 `test()` 无状态。
 */
const NEGATION_PATTERNS = [
  /不(?:是|会|能|在|有|属于)/,
  /(?:not|never|no|without|except)\s+[\p{L}\p{N}_]+/iu,
];

function extractFacts(content: string): Map<string, string[]> {
  const facts = new Map<string, string[]>();

  for (const pattern of FACT_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const subject = (match[1] ?? '').trim().toLowerCase();
      const obj = (match[2] ?? '').trim().toLowerCase();
      if (subject && obj) {
        const existing = facts.get(subject) || [];
        existing.push(obj);
        facts.set(subject, existing);
      }
    }
  }

  return facts;
}

function hasNegation(content: string): boolean {
  return NEGATION_PATTERNS.some((pattern) => pattern.test(content));
}

/**
 * 记忆冲突检测器
 * 通过提取事实断言（主语-谓语-宾语）比较记忆间的冲突
 */
export class MemoryConflictDetector {
  private config: ConflictDetectionConfig;

  constructor(config: Partial<ConflictDetectionConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 检测一组记忆中的信息冲突
   * @param memories 待检测的记忆列表
   * @returns 冲突检测结果列表
   */
  detect(memories: Memory[]): ConflictResult[] {
    const it = this.conflictCore(memories, 0);
    let step = it.next();
    while (!step.done) step = it.next();
    return step.value;
  }

  /**
   * 分片版冲突检测（D3）：每 `chunkPairs` 次比较让出一次事件循环。
   * **结果与 `detect` 逐条相同**（同一核心、同一判据），差别仅在让出。
   * 供空闲期维护使用（不在写入热路径调用）。
   */
  async detectChunked(
    memories: Memory[],
    chunkPairs: number = DEFAULT_CONFLICT_CHUNK_PAIRS
  ): Promise<ConflictResult[]> {
    const it = this.conflictCore(memories, Math.max(1, chunkPairs));
    let step = it.next();
    while (!step.done) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      step = it.next();
    }
    return step.value;
  }

  /**
   * 冲突检测核心（**单一实现**，D2/D3）。
   *
   * - **D2 预抽取**：进入双重循环前，按位置**每条只算一次** `extractFacts` / `hasNegation`；
   *   循环内只做 Map 查找。原实现每对都重算（O(n²) 次 regex）⇒ 全库接入会重演
   *   `memory-dedup-blocking-rootfix.md` 记的 41.9s 事件循环冻结。
   * - **D3 分片让出**：每累积 `chunkPairs` 次比较 `yield` 一次；`chunkPairs <= 0` 表示不让出
   *   （同步路径）。判据与语义**逐字不变** ⇒ 与改造前结果等价。
   */
  private *conflictCore(
    memories: Memory[],
    chunkPairs: number
  ): Generator<number, ConflictResult[], void> {
    if (!this.config.enabled || memories.length < 2) {
      return [];
    }

    // D2：每条记忆只抽取一次（与 MemoryConsolidator 的 D2′ 预分词同手法）
    const factsByIndex = memories.map((m) => extractFacts(m.content));
    const negations = memories.map((m) => hasNegation(m.content));

    const conflicts: ConflictResult[] = [];
    const processed = new Set<string>();
    let compared = 0;

    for (let i = 0; i < memories.length; i++) {
      const memA = memories[i];
      if (memA.content.length < this.config.minContentLength) continue;

      for (let j = i + 1; j < memories.length; j++) {
        const memB = memories[j];
        const pairKey = [memA.id, memB.id].sort().join(':');
        if (processed.has(pairKey)) continue;
        processed.add(pairKey);

        if (memB.content.length < this.config.minContentLength) continue;

        const result = this.comparePair(
          memA,
          memB,
          factsByIndex[i],
          factsByIndex[j],
          negations[i],
          negations[j]
        );
        compared++;
        if (result) {
          conflicts.push(result);
        }
        if (chunkPairs > 0 && compared % chunkPairs === 0) yield compared;
      }
    }

    return conflicts;
  }

  /**
   * 比较一对记忆是否存在冲突（事实/否定均由核心预抽取后传入）
   */
  private comparePair(
    memA: Memory,
    memB: Memory,
    factsA: Map<string, string[]>,
    factsB: Map<string, string[]>,
    negationA: boolean,
    negationB: boolean
  ): ConflictResult | null {
    if (factsA.size === 0 || factsB.size === 0) return null;

    for (const [subject, valuesA] of factsA) {
      const valuesB = factsB.get(subject);
      if (!valuesB) continue;

      for (const valA of valuesA) {
        for (const valB of valuesB) {
          if (valA !== valB) {
            if (negationA !== negationB) {
              return {
                memoryIdA: memA.id,
                memoryIdB: memB.id,
                conflictType: 'negation',
                subject,
                valueA: memA.content.substring(0, 80),
                valueB: memB.content.substring(0, 80),
                confidence: 0.6,
                description: `对"${subject}"存在肯定与否定冲突`,
              };
            }

            return {
              memoryIdA: memA.id,
              memoryIdB: memB.id,
              conflictType: 'fact_value',
              subject,
              valueA: valA,
              valueB: valB,
              confidence: 0.5,
              description: `对"${subject}"的事实描述不同："${valA}" vs "${valB}"`,
            };
          }
        }
      }
    }

    return null;
  }
}
