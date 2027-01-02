/**
 * 内存水位监测器（2026-09-02，OS kswapd 式水位机制，详见
 * dev_docs/内存水位触发机制-详细设计-20260902.md）
 *
 * 背景：实测"上下文 ≤23K tokens 仍 RSS 3.6GB / heapTotal 1.4GB / heapUsed 1GB"
 * ——内存压力与上下文体积解耦，token-% 触发看不到内存压力。本模块在既有
 * token-% 触发之外，按**实测内存水位**（rss/heapTotal/事件循环滞后）判定
 * L0/L1/L2 并驱动分级回收：
 *   - L0 (soft1)：脏页写回(flush 会话缓冲) + 非关键后台任务暂停
 *   - L1 (soft2)：后台摘要调度（缩小下一轮工作集 / 收紧分层窗口）
 *   - L2 (hard) ：前台回收 + 并发节流（沿用既有 45K 分层压缩路径）
 *
 * 镜像 OS 语义：
 *   - 水位预警先行（请求/工具轮边界 tick，非 60s 采样滞后）
 *   - 分级回收先廉价(无损)后昂贵(有损)
 *   - 防抖（同级别 30s 冷却）+ 升级（回收后仍超 → 升一级）
 *   - 反向扩张（session_lookup 命中率/重复压缩率升高 → 放宽窗口，thrashing 防护）
 *
 * 开关/参数（env）：
 *   MEM_PRESSURE=0          全局关闭
 *   MEM_PRESSURE_SOFT1_MB / SOFT2_MB / HARD_MB   默认 2400/3000/4000（相对基线的
 *                                                绝对下限，防止低内存机误判）
 *   MEM_PRESSURE_LAG_MS      事件循环滞后阈值（默认 2000）
 *   MEM_PRESSURE_COOLDOWN_MS 同级别冷却（默认 30_000）
 *   MEM_PRESSURE_RECOVER_MB  回落判定缓冲（默认 512）
 */
import { getLogger } from '..';
import { getRuntimeConfig } from '@openliri/infra/config';

// 以下 env 读取均经统一出入口（R05-012）
const MEM_PRESSURE_ENABLED = getRuntimeConfig<string>('monitoring.memoryPressure.enabled') !== '0';

const SOFT1_MB = Number(getRuntimeConfig<string>('monitoring.memoryPressure.soft1Mb'));
const SOFT2_MB = Number(getRuntimeConfig<string>('monitoring.memoryPressure.soft2Mb'));
const HARD_MB = Number(getRuntimeConfig<string>('monitoring.memoryPressure.hardMb'));
const LAG_MS = Number(getRuntimeConfig<string>('monitoring.memoryPressure.lagMs'));
const COOLDOWN_MS = Number(
  getRuntimeConfig<string>('monitoring.memoryPressure.cooldownMs')
);
const RECOVER_MB = Number(getRuntimeConfig<string>('monitoring.memoryPressure.recoverMb'));

/** 分层窗口收紧量（L1 压力下把默认 45K 窗口收紧到 32K，缩小下一轮工作集） */
export const PRESSURE_LAYER_WINDOW_OVERRIDE = 32_000;

/** 事件循环滞后探针参数（2026-09-02 v1.1 补全 lag 分支） */
const LAG_PROBE_MAX_INTERVAL_MS = 10_000; // 低负载下最长探测间隔
const LAG_PROBE_REPORT_MIN_MS = 100; // 仅当实测滞后 ≥100ms 才回喂（过滤 jitter）

/** 反向扩张（thrashing 防护）参数（2026-09-02 v1.1 复查 §3.2） */
// 经统一出入口（R05-012）
const RELAX_DISABLED = getRuntimeConfig<string>('monitoring.memoryPressure.relax') === '0'; // kill-switch
const RELAX_WINDOW_MS = 60_000; // 放宽时长：60s 后若压力仍在则复收紧
const RELAX_CONSECUTIVE = 2; // 60s 内连续反向信号 ≥2 次才触发放宽（防抖动）

/** 压力级别：0=正常；1=L0(soft1)；2=L1(soft2)；3=L2(hard) */
export type PressureLevel = 0 | 1 | 2 | 3;

interface Sample {
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
}

export interface PressureSnapshot {
  level: PressureLevel;
  rssMb: number;
  heapTotalMb: number;
  heapUsedMb: number;
  baselineRssMb: number;
  lagMs: number;
  reason?: string;
}

// R11-001（2026-09-24）：改用零样板门面 getLogger(module) —— 默认 INFO/json 形态，
// 与原显式构造等价且复用单例；禁止直接构造 Logger 实例。
const logger = getLogger('memory:pressure');

class MemoryPressureMonitor {
  private baselineRssMb = 0;
  private firstSampleRss = 0;
  private baselineSamples: number[] = [];
  private baselineDone = false;
  private level: PressureLevel = 0;
  private lastActionAt: Record<PressureLevel, number> = {
    0: 0,
    1: 0,
    2: 0,
    3: 0,
  };
  private recoverSince = 0;
  private lastRssMb = 0;
  private lastProbeAt = 0;
  private probePending = false;
  private relaxUntil = 0;
  private lastReverseAt = 0;
  private reverseConsecutive = 0;
  private readonly listeners = new Set<(level: PressureLevel) => void>();

  // 可观测计数
  private counters = {
    trigger: 0,
    escalate: 0,
    recover: 0,
    reverseWindow: 0,
    relax: 0,
    flushAction: 0,
    pauseAction: 0,
    // #2687：水位触发时执行的确定性轻量回收观测
    reclaimAction: 0,
    gcAction: 0,
  };

  /**
   * 订阅分级动作（订阅方如 ChatManager L0→flush、后台任务→暂停）。
   * 仅当发生"进入更高级别"时通知（0 级不通知）。
   */
  subscribe(fn: (level: PressureLevel) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getCounters(): Readonly<typeof this.counters> {
    return this.counters;
  }

  isUnderPressure(): boolean {
    return this.level >= 1;
  }

  currentLevel(): PressureLevel {
    return this.level;
  }

  /**
   * 分层窗口生效值：L1+ 压力下收紧（供 ReActToolLoop 读取，
   * 替代固定的 REACT_LAYER_WINDOW_TOKENS，缩小压力期工作集）。
   * 反向放宽窗口内（recordReverseSignal 触发）恢复默认，60s 后复收紧。
   */
  effectiveLayerWindow(defaultWindow: number): number {
    if (Date.now() < this.relaxUntil) return defaultWindow;
    return this.level >= 2
      ? Math.min(defaultWindow, PRESSURE_LAYER_WINDOW_OVERRIDE)
      : defaultWindow;
  }

  /**
   * 由请求/工具轮边界调用（轻量：一次 memoryUsage + 事件循环滞后探测）。
   * 只在"级别变化/冷却期满"时打日志与通知，正常路径零日志。
   */
  tick(lagMs = 0): void {
    if (!MEM_PRESSURE_ENABLED) return;
    this.feed(this.sample(), lagMs);
    this.maybeScheduleLagProbe();
  }

  private sample(): Sample {
    const m = process.memoryUsage();
    return {
      rssMb: m.rss / 1048576,
      heapUsedMb: m.heapUsed / 1048576,
      heapTotalMb: m.heapTotal / 1048576,
    };
  }

  /**
   * 事件循环滞后探针（2026-09-02 v1.1 补全 lag 分支）：
   * 0ms 定时器在事件循环空闲时 ~0-2ms 触发；若被 GC 全堆回收阻塞（STW 秒级），
   * 触发时刻已晚 → 实测滞后 ≈ 阻塞时长（标准 eventloop.lag 度量）。
   * 触发时机：处于压力中（每 tick 评估）或距上次探测 ≥10s（低负载兜底）。
   */
  private maybeScheduleLagProbe(): void {
    const now = Date.now();
    if (this.probePending) return;
    if (this.level > 0 || now - this.lastProbeAt >= LAG_PROBE_MAX_INTERVAL_MS) {
      this.probePending = true;
      const start = performance.now();
      setTimeout(() => {
        this.probePending = false;
        this.lastProbeAt = Date.now();
        const lagMs = Math.max(0, Math.round(performance.now() - start));
        // 仅把真实滞后（≥100ms，过滤 timer jitter）回喂水位判定，
        // 使 assess 的 lag 分支（≥2s→L1 迹象 / ≥5s→hard）真正生效
        if (lagMs >= LAG_PROBE_REPORT_MIN_MS) {
          this.feed(this.sample(), lagMs);
        }
      }, 0);
    }
  }

  /** 喂入样本（测试可直接调用；生产走 tick）。lagMs=0 表示未观测到滞后。 */
  feed(sample: Sample, lagMs = 0): PressureSnapshot {
    const rssMb = sample.rssMb;
    this.lastRssMb = rssMb;
    if (this.firstSampleRss === 0) this.firstSampleRss = rssMb;
    this.learnBaseline(sample);
    const snap = this.assess(rssMb, sample, lagMs);
    this.maybePublish(snap);
    return snap;
  }

  private learnBaseline(sample: Sample): void {
    if (this.baselineDone) return;
    // 取启动后前 12 个采样的低水位 min 作为空闲基线（本机实测 ~1.33-1.43GB）
    this.baselineSamples.push(sample.rssMb);
    if (this.baselineSamples.length >= 12) {
      this.baselineRssMb = Math.min(...this.baselineSamples);
      this.baselineDone = true;
      logger.info('memory:pressure 基线已学习', {
        baselineRssMb: Math.round(this.baselineRssMb),
        samples: this.baselineSamples.length,
      });
    }
  }

  private assess(
    rssMb: number,
    sample: Sample,
    lagMs: number
  ): PressureSnapshot {
    // 基线 fallback（2026-09-02 标定实证修复）：基线 12 tick 学成前用**首样本**
    // 作基线，避免"用当前高 RSS 当基线 → 阈值被抬高 → 早期尖峰盲区"
    //（标定跑批首轮 RSS 已 2.6GB 但未触发 L0，即因此盲区）
    const base = this.baselineRssMb || this.firstSampleRss || rssMb;
    const hard = Math.max(base + 2400, HARD_MB);
    const soft2 = Math.max(base + 1600, SOFT2_MB);
    const soft1 = Math.max(base + 1000, SOFT1_MB);
    const hardLag = lagMs >= 5000;

    let level: PressureLevel = 0;
    let reason: string | undefined;
    if (rssMb > hard || hardLag) {
      level = 3;
      reason = hardLag
        ? `lag=${lagMs}ms(≥5000)`
        : `rss=${rssMb.toFixed(0)}>${Math.round(hard)}`;
    } else if (rssMb > soft2) {
      level = 2;
      reason = `rss=${rssMb.toFixed(0)}>${Math.round(soft2)}`;
    } else if (rssMb > soft1) {
      level = 1;
      reason = `rss=${rssMb.toFixed(0)}>${Math.round(soft1)}`;
    }

    // 事件循环滞后（非 hard）视为 L1(soft2) 压力迹象（GC 全堆回收中）
    if (level < 2 && lagMs > 0 && lagMs >= LAG_MS && rssMb > soft1) {
      level = 2;
      reason = `lag=${lagMs}ms(≥${LAG_MS}) 且 rss 已超 soft1`;
    }

    return {
      level,
      rssMb,
      heapTotalMb: sample.heapTotalMb,
      heapUsedMb: sample.heapUsedMb,
      baselineRssMb: base,
      lagMs,
      reason,
    };
  }

  private maybePublish(snap: PressureSnapshot): void {
    const now = Date.now();
    const { level } = snap;

    if (level === 0) {
      // 恢复：低于 soft1-缓冲且稳定（连续恢复窗口）→ 降级并通知
      const recoverBelow = snap.baselineRssMb + 1000 - RECOVER_MB;
      if (this.level > 0 && snap.rssMb < recoverBelow) {
        if (this.recoverSince === 0) this.recoverSince = now;
        if (now - this.recoverSince >= 60_000) {
          this.counters.recover++;
          logger.info('memory:pressure 水位恢复', {
            fromLevel: this.level,
            rssMb: Math.round(snap.rssMb),
            baselineRssMb: Math.round(snap.baselineRssMb),
            counters: this.counters,
          });
          this.level = 0;
          this.recoverSince = 0;
        }
      } else {
        this.recoverSince = 0;
      }
      return;
    }

    // 进入更高级别或冷却期满可重复通知
    if (
      level > this.level ||
      (level === this.level && now - this.lastActionAt[level] >= COOLDOWN_MS)
    ) {
      const escalated = level > this.level;
      this.level = level;
      this.lastActionAt[level] = now;
      this.counters.trigger++;
      if (escalated) this.counters.escalate++;
      logger.warn('memory:pressure 水位触发', {
        level,
        rssMb: Math.round(snap.rssMb),
        heapTotalMb: Math.round(snap.heapTotalMb),
        heapUsedMb: Math.round(snap.heapUsedMb),
        lagMs: snap.lagMs,
        baselineRssMb: Math.round(snap.baselineRssMb),
        reason: snap.reason,
      });
      for (const fn of this.listeners) {
        try {
          fn(level);
        } catch {
          // @ignore-catch — 订阅者动作失败不阻断监测（CS03）
        }
      }
      // #2687：水位触发不再只告警——执行确定性轻量回收（可用时触发运行时 GC），
      // 并记录回收前后 RSS/heap 归因，便于验证是否真的回落。
      this.performReclaim(snap, level);
    }
  }

  /**
   * #2687：压力触发时的轻量回收动作。
   * - 运行时暴露 GC（Bun.gc / globalThis.gc）时触发一次，释放可回收堆对象；
   * - 清理基线采样临时缓冲；
   * - 记录回收前后 RSS/heapUsed 与动作名，便于归因峰值是否回落。
   */
  private performReclaim(snap: PressureSnapshot, level: PressureLevel): void {
    const beforeRssMb = Math.round(this.sample().rssMb);
    let action = 'none';
    try {
      const bunGc = (
        globalThis as unknown as { Bun?: { gc?: (force?: boolean) => void } }
      ).Bun?.gc;
      if (typeof bunGc === 'function') {
        bunGc(true);
        action = 'bun.gc';
      } else {
        const nodeGc = (globalThis as unknown as { gc?: () => void }).gc;
        if (typeof nodeGc === 'function') {
          nodeGc();
          action = 'gc';
        }
      }
    } catch {
      // @ignore-catch — GC 不可用/失败不阻断监测，如实记录 gc_failed（随后 logger.info 上报 action）
      action = 'gc_failed';
    }
    if (this.baselineDone && this.baselineSamples.length > 12) {
      this.baselineSamples = this.baselineSamples.slice(-12);
    }
    const after = this.sample();
    const afterRssMb = Math.round(after.rssMb);
    this.counters.reclaimAction++;
    if (action === 'bun.gc' || action === 'gc') this.counters.gcAction++;
    logger.info('memory:pressure 回收动作', {
      level,
      action,
      reason: snap.reason,
      beforeRssMb,
      afterRssMb,
      reclaimedMb: Math.max(0, beforeRssMb - afterRssMb),
      beforeHeapUsedMb: Math.round(snap.heapUsedMb),
      afterHeapUsedMb: Math.round(after.heapUsedMb),
      counters: this.counters,
    });
  }

  /**
   * 反向扩张（thrashing 防护，2026-09-02 v1.1 §3.2）：
   * 外部上报反向信号（同会话 60s 内重复分层压缩 / session_lookup 命中率突升）。
   * 守卫（防误放宽，三重）：
   *   ① MEM_PRESSURE_RELAX=0 关闭；
   *   ② 仅压力 L1+(level≥2) 时生效——正常负载的周期性压缩不触发；
   *   ③ 60s 内连续 ≥2 次信号才放宽（防单次抖动）。
   * 放宽 = 撤销 32K 收紧、恢复默认窗口 60s（有界；到期后若压力仍在则复收紧，
   * 期间产生的过度收紧/重做将被容忍并记录）。放宽不改变有损压缩本身。
   */
  recordReverseSignal(sessionId: string, reason: string): void {
    if (!MEM_PRESSURE_ENABLED || RELAX_DISABLED) return;
    const now = Date.now();
    this.counters.reverseWindow++;
    if (this.level < 2) return; // 守卫②：仅压力下
    if (now < this.relaxUntil) return; // 已放宽中
    this.reverseConsecutive =
      now - this.lastReverseAt <= RELAX_WINDOW_MS
        ? this.reverseConsecutive + 1
        : 1;
    this.lastReverseAt = now;
    logger.warn('memory:pressure 反向信号（窗口可能过小）', {
      sessionId,
      reason,
      consecutive: this.reverseConsecutive,
      level: this.level,
    });
    if (this.reverseConsecutive >= RELAX_CONSECUTIVE) {
      this.relaxUntil = now + RELAX_WINDOW_MS;
      this.reverseConsecutive = 0;
      this.counters.relax++;
      logger.warn(
        'memory:pressure 反向放宽窗口（恢复默认分层窗口 60s 后复收紧）',
        {
          sessionId,
          reason,
          level: this.level,
          relaxCount: this.counters.relax,
        }
      );
    }
  }
}

/** 单例（对齐 getLogger/getToolRegistry 风格） */
let instance: MemoryPressureMonitor | null = null;
export function getMemoryPressureMonitor(): MemoryPressureMonitor {
  if (!instance) instance = new MemoryPressureMonitor();
  return instance;
}

/** 便捷读取：是否处于压力中（后台任务暂停/节流用） */
export function isMemoryUnderPressure(): boolean {
  return getMemoryPressureMonitor().isUnderPressure();
}

/** 测试用：重置单例（隔离用例状态；生产勿调） */
export function resetMemoryPressureMonitorForTest(): void {
  instance = null;
}
