/**
 * 伙伴读记忆端口（2026-11-25，`.trae/specs/dream-buddy-wiring.md` P2-1）
 *
 * 消费方声明最小契约：buddy 包**不直接依赖**记忆实现，也不使用隐式全局单例；
 * 由 app 组合根（`entrypoints/init.ts`）注入真实实现（`MemoryManager`）。
 * 未注入 ⇒ 伙伴不引用记忆，行为与接线前一致（不静默伪造记忆）。
 */

/** 单条记忆摘要（buddy 侧只读展示所需的最小字段） */
export interface BuddyMemoryDigest {
  /** 记忆名称（`MEMORY.md` 索引条目标题） */
  name: string;
  /** 记忆描述（索引条目的一行钩子） */
  description: string;
}

/** 记忆读取端口 */
export interface BuddyMemoryPort {
  /**
   * 按更新时间倒序取最近 N 条记忆
   * @param query 可选查询词（用户输入原文）；实现可据此做关键词相关性排序/过滤
   */
  getRecentMemories(
    limit: number,
    query?: string
  ): Promise<BuddyMemoryDigest[]>;
}

function queryTokens(raw: string): string[] {
  const tokens = new Set<string>();
  const lower = raw.trim().toLowerCase();
  if (!lower) return [];
  for (const part of lower.split(/[\s,，。.!?！？;；:：/\\|()（）[\]【】]+/)) {
    if (part) tokens.add(part);
  }
  // 中文无空格：补 2 字滑窗，支持“TypeScript 偏好”类关键词命中
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length <= 2) tokens.add(run);
    for (let i = 0; i < run.length - 1; i++) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return [...tokens];
}

/**
 * 按查询词筛选候选记忆；无命中时回退到原始最近列表（不伪造新内容）
 */
export function selectBuddyMemoryDigests(
  memories: BuddyMemoryDigest[],
  limit: number,
  query?: string
): BuddyMemoryDigest[] {
  const safeLimit =
    Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  if (safeLimit === 0) return [];
  const tokens = queryTokens(query ?? '');
  if (tokens.length === 0) return memories.slice(0, safeLimit);
  const matched = memories.filter((memory) => {
    const text = `${memory.name}\n${memory.description}`.toLowerCase();
    return tokens.some((token) => text.includes(token));
  });
  return (matched.length > 0 ? matched : memories).slice(0, safeLimit);
}

let injectedPort: BuddyMemoryPort | null = null;

/** 注入实现（传 null 撤回注入）；由 app 组合根在启动期调用 */
export function setBuddyMemoryPort(port: BuddyMemoryPort | null): void {
  injectedPort = port;
}

/** 取当前实现（未注入 ⇒ null） */
export function getBuddyMemoryPort(): BuddyMemoryPort | null {
  return injectedPort;
}
