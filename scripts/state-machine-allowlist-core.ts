/**
 * R09-006 状态机豁免清单的**分类与棘轮**纯核心（2027-01-02 SM-0/SM-3）。
 *
 * 背景：R09-006 门禁扩展覆盖 `export type *Status/*State = 'a' | 'b'` 后，
 * 存量类型联合按「catalog / allowlist（分类+owner+reason）/ to-migrate（带优先级与到期）」
 * 收口；本模块提供纯函数（零 I/O）供守卫测试复用：
 * - `evaluateAllowlistRatchet`：豁免总数 / type-union 数 / to-migrate 数不得超过基线，
 *   且 to-migrate 条目不得过期（到期未迁移 ⇒ 失败）。
 *
 * 与 `stateLiteralRatchetCore.ts` 同哲学：只减不增；扩容必须显式改基线（可见 diff）。
 */

/** 允许的分类（`catalog` 不落豁免清单，由定义目录承载） */
export const ALLOWLIST_CATEGORIES = [
  'ui-display',
  'frontend-mirror',
  'protocol-contract',
  'domain-local',
  'derived-vocabulary',
  'to-migrate',
] as const;

export type AllowlistCategory = (typeof ALLOWLIST_CATEGORIES)[number];

/** 豁免清单条目（所有条目必须带 owner、reason 与复核到期日 expiresOn） */
export interface StateMachineAllowlistEntry {
  file: string;
  exportName: string;
  kind?: 'type-union' | string;
  category?: AllowlistCategory | string;
  owner?: string;
  priority?: 'P1' | 'P2' | string;
  expiresOn?: string;
  reason?: string;
}

/** 豁免清单棘轮基线（`.trae/architecture/state-machine-allowlist-baseline.json`） */
export interface StateMachineAllowlistBaseline {
  version: number;
  note?: string;
  updatedAt?: string;
  maxExemptions: number;
  maxTypeUnionExemptions: number;
  maxToMigrate: number;
}

/**
 * 评估豁免清单是否满足棘轮约束；返回违规描述数组（空 = 通过）。
 *
 * @param today YYYY-MM-DD（默认当前 UTC 日期；测试可注入固定日期）
 */
export function evaluateAllowlistRatchet(
  entries: readonly StateMachineAllowlistEntry[],
  baseline: StateMachineAllowlistBaseline,
  today: string = new Date().toISOString().slice(0, 10)
): string[] {
  const violations: string[] = [];

  if (entries.length > baseline.maxExemptions) {
    violations.push(
      `豁免总数 ${entries.length} 超过基线 ${baseline.maxExemptions}（只减不增；扩容须显式改基线并给出理由）`
    );
  }

  const typeUnions = entries.filter((e) => e.kind === 'type-union');
  if (typeUnions.length > baseline.maxTypeUnionExemptions) {
    violations.push(
      `type-union 豁免数 ${typeUnions.length} 超过基线 ${baseline.maxTypeUnionExemptions}`
    );
  }

  const toMigrate = entries.filter((e) => e.category === 'to-migrate');
  if (toMigrate.length > baseline.maxToMigrate) {
    violations.push(
      `to-migrate 条目数 ${toMigrate.length} 超过基线 ${baseline.maxToMigrate}`
    );
  }

  // SM-3（2027-01-02，#2953）：每条豁免必须有 owner 与复核到期日（到期未迁移/未续期即阻断）。
  for (const e of entries) {
    const id = `${e.file}#${e.exportName}`;
    if (!e.owner || e.owner.trim().length === 0) {
      violations.push(`${id} 缺少 owner`);
    }
    if (!e.expiresOn || !/^\d{4}-\d{2}-\d{2}$/.test(e.expiresOn)) {
      violations.push(`${id} 缺少合法到期日（YYYY-MM-DD）`);
      continue;
    }
    if (e.expiresOn < today) {
      violations.push(
        `${id} 已到期（${e.expiresOn} < ${today}）：须迁移到 StateMachine、删除或评审续期（更新 expiresOn 并留理由）`
      );
    }
  }

  for (const e of toMigrate) {
    const id = `${e.file}#${e.exportName}`;
    if (e.priority !== 'P1' && e.priority !== 'P2') {
      violations.push(`${id} 缺少合法优先级（P1/P2）`);
    }
  }

  return violations;
}
