// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * SkillUsageTracker — 技能使用遥测（P2-2，2026-09-02，对标 hermes skill_usage）
 *
 * 记录技能查看（skill_view）与执行（Skill）次数，持久化到 ~/.pyapp/data/skills-usage.json。
 * 为未来技能生命周期治理（active→stale→archived 策展，对标 hermes curator）提供数据基础。
 * 轻量实现：内存 Map + 防抖落盘（500ms）+ 启动加载；遥测失败不影响技能功能（CS03）。
 */

import { mkdir, readFile, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

const logger = getLogger('skills:usage');

/**
 * 技能使用**聚合统计**（每技能一行：查看/执行次数与时间戳）。
 *
 * R02-002（2026-09-24）：原名 `SkillUsageRecord`，与 `skills/persistence/types.ts`
 * 及 `skills/SkillUsageTracker.ts` 的"单次使用记录"**同名但结构完全不同**
 *（后者含 timestamp/durationMs/success/triggeredBy…）⇒ 极易误导入。
 * 现更名以消除歧义；该类型仅本文件内部使用，无外部消费方。
 */
export interface SkillUsageStats {
  /** 技能名 */
  skillName: string;
  /** 查看次数（skill_view 实际加载成功） */
  viewCount: number;
  /** 执行次数（Skill 工具执行成功） */
  useCount: number;
  /**
   * 2026-12-08（P1-2）：执行失败次数（Skill 工具抛错/返回失败）。
   * 与 `useCount` 合计即总执行次数；成功率 = useCount / (useCount + failureCount)。
   */
  failureCount?: number;
  /** 累计执行耗时（成功 + 失败，毫秒） */
  totalDurationMs?: number;
  /** 最近一次执行耗时（毫秒） */
  lastDurationMs?: number;
  /** 最近失败时间戳 */
  lastFailedAt?: number;
  /** 首次记录时间戳 */
  firstUsedAt: number;
  /** 最近查看时间戳 */
  lastViewedAt?: number;
  /** 最近执行时间戳 */
  lastUsedAt?: number;
}

/**
 * 纯函数：把一次执行结果写入统计（导出仅供门禁用例断言）。
 *
 * - success=true ⇒ useCount+1、lastUsedAt=now
 * - success=false ⇒ failureCount+1、lastFailedAt=now
 * - 两者都累计 totalDurationMs/lastDurationMs（传入时）
 */
export function applySkillOutcome(
  stats: SkillUsageStats,
  outcome: { success: boolean; durationMs?: number; now?: number }
): SkillUsageStats {
  const now = outcome.now ?? Date.now();
  const next: SkillUsageStats = {
    ...stats,
    failureCount: stats.failureCount ?? 0,
    totalDurationMs: stats.totalDurationMs ?? 0,
  };
  if (outcome.success) {
    next.useCount += 1;
    next.lastUsedAt = now;
  } else {
    next.failureCount = (next.failureCount ?? 0) + 1;
    next.lastFailedAt = now;
  }
  if (typeof outcome.durationMs === 'number') {
    next.totalDurationMs = (next.totalDurationMs ?? 0) + outcome.durationMs;
    next.lastDurationMs = outcome.durationMs;
  }
  return next;
}

/**
 * 2026-12-08（P1-2）：每技能质量读数（由累计统计派生）。
 * `successRate` / `avgDurationMs` 在无执行样本时为 `null`（不伪造 0）。
 *
 * 命名用 `SkillQualitySummary` 而非 `SkillUsageSummary`：后者已被
 * `skills/SkillUsageTracker.ts`（单次使用记录聚合）占用，避免同名歧义（R02-002 同类教训）。
 */
export interface SkillQualitySummary {
  skillName: string;
  /**
   * 查看次数（`skill(op=view)` 实际加载成功的次数）。
   *
   * 2026-12-08：**纳入技能读数但不等同于执行** —— 模型常以 view 读取技能流程后
   * 直接按其执行（不再 `op=run`），只看 `totalRuns` 会让这类技能显示为"从未使用"。
   * 成功率/平均耗时仍只按执行样本计算，避免把"读了一次"算成"成功执行一次"。
   */
  viewCount: number;
  /** 最近查看时间戳（从未查看 ⇒ 缺省） */
  lastViewedAt?: number;
  /** 成功执行次数 */
  useCount: number;
  /** 失败执行次数 */
  failureCount: number;
  /** 总执行次数 = useCount + failureCount */
  totalRuns: number;
  /** 成功率（0–1）；无执行样本 ⇒ null */
  successRate: number | null;
  /** 平均执行耗时（毫秒）；无耗时样本 ⇒ null */
  avgDurationMs: number | null;
  /** 最近成功执行时间戳 */
  lastUsedAt?: number;
  /** 最近失败时间戳 */
  lastFailedAt?: number;
}

/** 纯函数：把累计统计折叠成可查询的质量读数（导出供门禁用例断言）。 */
export function summarizeSkillUsage(
  stats: SkillUsageStats
): SkillQualitySummary {
  const failureCount = stats.failureCount ?? 0;
  const totalRuns = stats.useCount + failureCount;
  const totalDurationMs = stats.totalDurationMs ?? 0;
  return {
    skillName: stats.skillName,
    viewCount: stats.viewCount ?? 0,
    ...(stats.lastViewedAt !== undefined
      ? { lastViewedAt: stats.lastViewedAt }
      : {}),
    useCount: stats.useCount,
    failureCount,
    totalRuns,
    successRate: totalRuns > 0 ? stats.useCount / totalRuns : null,
    avgDurationMs:
      totalRuns > 0 && totalDurationMs > 0
        ? Math.round(totalDurationMs / totalRuns)
        : null,
    lastUsedAt: stats.lastUsedAt,
    lastFailedAt: stats.lastFailedAt,
  };
}

/** 遥测侧车文件路径：~/.pyapp/data/skills-usage.json */
function usageFilePath(env: NodeJS.ProcessEnv = readUtilEnvSnapshot()): string {
  return join(resolveDataDir(env), 'skills-usage.json');
}

/**
 * 技能使用遥测（单例）
 */
class SkillUsageTracker {
  private records = new Map<string, SkillUsageStats>();
  private loaded = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  /** 启动/首次访问时加载持久化数据 */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await readFile(usageFilePath(), 'utf-8');
      const data = JSON.parse(raw) as Record<string, SkillUsageStats>;
      for (const [name, rec] of Object.entries(data)) {
        if (rec && typeof rec.skillName === 'string') {
          this.records.set(name, rec);
        }
      }
    } catch {
      // 文件不存在或损坏 → 空数据（遥测非关键，CS03）
    }
  }

  /** 记录一次技能查看（skill_view 实际加载成功） */
  async bumpView(skillName: string): Promise<void> {
    if (!skillName) return;
    await this.ensureLoaded();
    const rec = this.records.get(skillName) ?? {
      skillName,
      viewCount: 0,
      useCount: 0,
      firstUsedAt: Date.now(),
    };
    rec.viewCount += 1;
    rec.lastViewedAt = Date.now();
    this.records.set(skillName, rec);
    this.scheduleSave();
  }

  /** 记录一次技能执行（Skill 工具执行成功） */
  async bumpUse(skillName: string, durationMs?: number): Promise<void> {
    if (!skillName) return;
    await this.ensureLoaded();
    const rec = this.records.get(skillName) ?? {
      skillName,
      viewCount: 0,
      useCount: 0,
      firstUsedAt: Date.now(),
    };
    this.records.set(
      skillName,
      applySkillOutcome(rec, { success: true, durationMs })
    );
    this.scheduleSave();
  }

  /**
   * 2026-12-08（P1-2）：记录一次技能执行失败（含耗时）。
   * 与 `bumpUse` 共同构成"执行成功率"读数；查看次数不计入。
   */
  async bumpFailure(skillName: string, durationMs?: number): Promise<void> {
    if (!skillName) return;
    await this.ensureLoaded();
    const rec = this.records.get(skillName) ?? {
      skillName,
      viewCount: 0,
      useCount: 0,
      firstUsedAt: Date.now(),
    };
    this.records.set(
      skillName,
      applySkillOutcome(rec, { success: false, durationMs })
    );
    this.scheduleSave();
  }

  /** 读取全部使用记录（按 skillName 排序） */
  async getAll(): Promise<SkillUsageStats[]> {
    await this.ensureLoaded();
    return [...this.records.values()].sort((a, b) =>
      a.skillName.localeCompare(b.skillName)
    );
  }

  /** 读取单技能记录（无则 undefined） */
  async get(skillName: string): Promise<SkillUsageStats | undefined> {
    await this.ensureLoaded();
    return this.records.get(skillName);
  }

  /** 防抖落盘（500ms；进程退出前 flush） */
  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      void this.flush();
    }, 500);
  }

  /** 立即落盘（幂等；失败仅告警不阻断） */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.loaded) return;
    try {
      const file = usageFilePath();
      await mkdir(dirname(file), { recursive: true });
      const data: Record<string, SkillUsageStats> = {};
      for (const [name, rec] of this.records) data[name] = rec;
      await writeFile(file, JSON.stringify(data, null, 2), 'utf-8');
    } catch (err) {
      logger.warn('技能使用遥测落盘失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** 全局单例 */
export const skillUsageTracker = new SkillUsageTracker();
