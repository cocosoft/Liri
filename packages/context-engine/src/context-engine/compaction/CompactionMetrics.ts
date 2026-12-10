/**
 * FullCompactionDiagnostics — 全量压缩诊断追踪（Phase 5+）
 * 对标 PilotDeck compaction analytics + openclaw compaction hook metrics
 *
 * 追踪每级压缩的历史链，支持诊断命令：
 *   /context history  — 最近 N 次压缩历史
 *   /context snapshot — 当前上下文快照
 *   /context debug    — 压缩决策树打印
 */
import { getLogger } from '@openliri/infra/monitoring';
import { getModelThresholds } from '@openliri/token-budget/compactionDecision';
import type { RetentionResult } from './retentionProbe';
const logger = getLogger('context:compaction:diag');

const MAX_HISTORY_ENTRIES = 50;

export interface CompactionHistoryEntry {
  timestamp: string;
  tier: 1 | 2 | 3;
  trigger: string;
  beforeTokens: number;
  afterTokens: number;
  savingPercent: number;
  durationMs: number;
  sessionId?: string;
  decisions: string[];
  /**
   * M5（2026-10-06）：压缩后「关键实体保留度」——仅 **Tier 3 折叠区口径**产出
   * （`source` = 被折叠批原文 / `target` = 摘要文本；Tier 1/2 按设计有损、不产出摘要 ⇒ 缺省）。
   */
  retention?: RetentionResult;
}

export interface ContextSnapshot {
  sessionId: string;
  messageCount: number;
  estimatedTokens: number;
  compressionTier: number;
  memoryUsage: string;
  lastActivity: string;
}

/**
 * 压缩历史链追踪器
 */
class CompactionMetricsTracker {
  private history: CompactionHistoryEntry[] = [];
  private totalTier1 = 0;
  private totalTier2 = 0;
  private totalTier3 = 0;

  record(entry: CompactionHistoryEntry): void {
    this.history.push(entry);
    if (this.history.length > MAX_HISTORY_ENTRIES) {
      this.history.shift();
    }

    switch (entry.tier) {
      case 1:
        this.totalTier1++;
        break;
      case 2:
        this.totalTier2++;
        break;
      case 3:
        this.totalTier3++;
        break;
    }

    logger.info('compaction:recorded', {
      tier: entry.tier,
      trigger: entry.trigger,
      savingPercent: entry.savingPercent,
      durationMs: entry.durationMs,
    });
  }

  /** 获取最近 N 条历史 */
  getHistory(n = 10): CompactionHistoryEntry[] {
    return this.history.slice(-n);
  }

  /** 获取压缩统计摘要 */
  getSummary(): {
    total: number;
    byTier: Record<number, number>;
    averageSavings: number;
  } {
    const total = this.totalTier1 + this.totalTier2 + this.totalTier3;
    const avgSavings =
      this.history.length > 0
        ? this.history.reduce((s, e) => s + e.savingPercent, 0) /
          this.history.length
        : 0;

    return {
      total,
      byTier: { 1: this.totalTier1, 2: this.totalTier2, 3: this.totalTier3 },
      averageSavings: Math.round(avgSavings * 100) / 100,
    };
  }

  /** 格式化压缩历史（用于 /context history 命令） */
  formatHistory(n = 10): string {
    const entries = this.getHistory(n);
    if (entries.length === 0) return 'No compaction history';

    const lines = [
      `## Compaction History (last ${entries.length})`,
      '| Time | Tier | Trigger | Before | After | Saved | Duration |',
      '|------|------|---------|--------|-------|-------|----------|',
    ];

    for (const e of entries) {
      lines.push(
        `| ${e.timestamp.slice(11, 19)} | T${e.tier} | ${e.trigger} | ${e.beforeTokens} | ${e.afterTokens} | ${e.savingPercent.toFixed(1)}% | ${e.durationMs}ms |`
      );
    }

    return lines.join('\n');
  }

  /** 格式化当前状态（用于 /context snapshot 命令） */
  formatSnapshot(snapshot: ContextSnapshot): string {
    return [
      `## Context Snapshot`,
      `- Session: ${snapshot.sessionId}`,
      `- Messages: ${snapshot.messageCount}`,
      `- Estimated Tokens: ${snapshot.estimatedTokens.toLocaleString()}`,
      `- Compression Tier: ${snapshot.compressionTier}`,
      `- Memory: ${snapshot.memoryUsage}`,
      `- Last Activity: ${snapshot.lastActivity}`,
    ].join('\n');
  }

  /** 格式化压缩决策树（用于 /context debug 命令） */
  formatDebugTree(model = ''): string {
    const summary = this.getSummary();
    // C8 修复（压缩链路排查 2026-08-13）：阈值动态读取——小窗口模型（<128K）
    // 触发水位 60%/70%，大窗口 85%/92%（AutoCompactionPolicy 构造默认），
    // 不再硬编码文案（原 85/92% 对 llama.cpp 等小窗口模型失真）。
    // C7 收敛：阈值统一取自 UnifiedTokenTracker.getModelThresholds（模型前缀表）
    const { warn: warnRatio, compact: blockRatio } = getModelThresholds(model);
    const warnPct = Math.round(warnRatio * 100);
    const blockPct = Math.round(blockRatio * 100);
    // 大窗口（默认任务 200K）阈值用于对比说明；'default' 为任务路由名，非具体模型
    const large = getModelThresholds('default');
    const largeWarn = Math.round(large.warn * 100);
    const largeBlock = Math.round(large.compact * 100);

    // 阈值渲染日志（C8 观察用）：记录 model 入参、原始小数阈值、渲染后百分比与窗口对比，
    // 便于核对 /context debug 输出与实际触发水位（evaluate 的 warnRatio/blockRatio）一致
    logger.info('compaction:debug_tree_thresholds', {
      model: model || '(default task)',
      warnRatio,
      blockRatio,
      warnPct,
      blockPct,
      largeWarn,
      largeBlock,
      isSmallWindow: warnPct < 85, // 60/70 = 小窗口；85/92 = 大窗口
      historyTotal: summary.total,
      historyT1: summary.byTier[1],
      historyT2: summary.byTier[2],
      historyT3: summary.byTier[3],
    });

    return [
      '## Compaction Debug Tree',
      '',
      '### Compaction Thresholds（C7 收敛：UnifiedTokenTracker）',
      `  < ${warnPct}% → skip`,
      `  ${warnPct}-${blockPct}% → warn → recommend MicroCompact (Tier 1) or Snip (Tier 2)`,
      `  > ${blockPct}% → trigger → Full Compaction (Tier 3)`,
      `  (当前 ${warnPct}/${blockPct}%；大窗口 ${largeWarn}/${largeBlock}%)`,
      `  Anti-flap: skip if last 2 Tier 3 each saved < 10%`,
      '',
      '### History Summary',
      `  Total: ${summary.total} (T1: ${summary.byTier[1]}, T2: ${summary.byTier[2]}, T3: ${summary.byTier[3]})`,
      `  Avg Savings: ${summary.averageSavings}%`,
    ].join('\n');
  }
}

export const compactionMetricsTracker = new CompactionMetricsTracker();
