/**
 * DiscoveryGates — 9 种门控系统
 *
 * P0-2: 对标 PilotDeck 门控。
 *
 * evaluate(): 完整检查 9 种门控，全部通过才放行。
 * quickRecheck(): 仅检查可能在门控通过后发生变化的关键条件
 *   （agent_busy / recent_user_msg），用于 discovery/execution 入口前二次确认。
 */
import { existsSync } from 'fs';
import type { GateResult, GateReason, AlwaysOnConfig } from './types';
import type { SignalWatcher } from './SignalWatcher';

export class DiscoveryGates {
  private config: AlwaysOnConfig;
  private signalWatcher: SignalWatcher;
  private enabled = true;
  /**
   * 项目级暂停（2026-11-03）：用户在项目菜单里暂停该项目的自主执行。
   *
   * 与全局 `enabled` 分开记：日志/判定能区分「整体关闭」与「只关了这一个项目」
   * （`GateReason.project_disabled` 此前是死枚举）。
   */
  private projectPaused = false;
  private lastRun = 0;
  private lastUserMsg = 0;
  private todayCount = 0;
  private isDormant = false;
  private isBusy = false;
  private projectPath: string;
  private todayDate = new Date().toDateString();

  constructor(
    config: AlwaysOnConfig,
    signalWatcher: SignalWatcher,
    projectPath: string
  ) {
    this.config = config;
    this.signalWatcher = signalWatcher;
    this.projectPath = projectPath;
  }

  /** 设置外部状态 */
  setEnabled(v: boolean): void {
    this.enabled = v;
  }
  /** 项目级暂停（与全局 `enabled` 分开，见字段注释） */
  setProjectPaused(v: boolean): void {
    this.projectPaused = v;
  }
  setLastRun(t: number): void {
    this.lastRun = t;
  }
  setLastUserMsg(t: number): void {
    this.lastUserMsg = t;
  }
  recordRun(): void {
    this.lastRun = Date.now();
    // 检查是否跨天，重置日预算计数
    const today = new Date().toDateString();
    if (today !== this.todayDate) {
      this.todayDate = today;
      this.todayCount = 0;
    }
    this.todayCount++;
  }
  setDormant(v: boolean): void {
    this.isDormant = v;
  }
  setBusy(v: boolean): void {
    this.isBusy = v;
  }
  setProjectPath(p: string): void {
    this.projectPath = p;
  }

  /** 完整门控检查 */
  evaluate(): GateResult {
    const result = this.evaluateRules();
    // 2026-11-03 P1：记录最近一次门控结论（前端"为什么没在跑"的唯一来源）
    this.lastGate = {
      passed: result.passed,
      reason: result.reason,
      detail: result.detail,
      at: Date.now(),
    };
    return result;
  }

  /** 最近一次门控结论（未评估过 ⇒ `null`） */
  private lastGate: {
    passed: boolean;
    reason?: GateReason;
    detail?: string;
    at: number;
  } | null = null;

  /** 2026-11-03 P1：只读快照（供 `/v1/autonomy/status`；不暴露内部可变状态） */
  snapshot(): {
    enabled: boolean;
    projectPaused: boolean;
    lastRunAt: number;
    todayCount: number;
    dailyBudget: number;
    cooldownMinutes: number;
    lastGate: {
      passed: boolean;
      reason?: GateReason;
      detail?: string;
      at: number;
    } | null;
  } {
    return {
      enabled: this.enabled,
      projectPaused: this.projectPaused,
      lastRunAt: this.lastRun,
      todayCount: this.todayCount,
      dailyBudget: this.config.dailyBudget,
      cooldownMinutes: this.config.cooldownMinutes,
      lastGate: this.lastGate,
    };
  }

  private evaluateRules(): GateResult {
    // 1. 全局禁用
    if (!this.enabled)
      return this.fail('disabled', 'AlwaysOn is globally disabled');
    // 1.5 项目级暂停（用户在该项目菜单里暂停）
    if (this.projectPaused)
      return this.fail(
        'project_disabled',
        'Autonomy is paused for this project by user setting'
      );
    // 2. 项目路径不存在
    if (!this.projectPath || !existsSync(this.projectPath))
      return this.fail(
        'project_missing',
        `Project path not found: ${this.projectPath}`
      );
    // 3. 闲置但无文件变更信号
    if (this.isDormant && !this.signalWatcher.hasSignal())
      return this.fail(
        'dormant_no_signal',
        'Project is dormant with no file change signals'
      );
    // 4. Agent 正忙（用户会话进行中）
    if (this.isBusy)
      return this.fail(
        'agent_busy',
        'Agent is currently processing a user session'
      );
    // 5. 最近有用户消息
    if (
      Date.now() - this.lastUserMsg <
      this.config.recentUserMsgMinutes * 60_000
    ) {
      const mins = this.config.recentUserMsgMinutes;
      return this.fail(
        'recent_user_msg',
        `User was active within the last ${mins} minutes`
      );
    }
    // 6. 冷却期
    const cooldownMs = this.config.cooldownMinutes * 60_000;
    if (Date.now() - this.lastRun < cooldownMs) {
      return this.fail(
        'cooldown',
        `Cooldown period active (${this.config.cooldownMinutes} minutes)`
      );
    }
    // 7. 日预算用尽
    if (this.todayCount >= this.config.dailyBudget) {
      return this.fail(
        'daily_budget',
        `Daily budget exhausted (${this.todayCount}/${this.config.dailyBudget})`
      );
    }
    // 8. 全局锁占用（由 ResourceArbiter 管理，不在此处检查）
    return this.pass();
  }

  /**
   * 人类显式触发的门控：只保留“禁止执行”的硬约束（全局关闭 / 项目暂停 / 项目路径缺失），
   * 跳过后台专用门控（dormant/busy/recent_user_msg/cooldown/daily_budget）——
   * 人类主动要求立即运行，不该被“用户刚活跃/冷却中/日预算用完”拦住。
   */
  evaluateHumanTrigger(): GateResult {
    if (!this.enabled)
      return this.fail('disabled', 'AlwaysOn is globally disabled');
    if (this.projectPaused)
      return this.fail(
        'project_disabled',
        'Autonomy is paused for this project by user setting'
      );
    if (!this.projectPath || !existsSync(this.projectPath))
      return this.fail(
        'project_missing',
        `Project path not found: ${this.projectPath}`
      );
    return this.pass();
  }

  /**
   * 快速重检：仅检查可能在门控通过后发生变化的关键条件。
   * 用于 discovery()/execution() 入口前二次确认（防止用户突然发消息）
   */
  quickRecheck(): GateResult {
    if (this.isBusy)
      return this.fail(
        'agent_busy',
        'Re-check: agent became busy after gate passed'
      );
    if (
      Date.now() - this.lastUserMsg <
      this.config.recentUserMsgMinutes * 60_000
    ) {
      return this.fail(
        'recent_user_msg',
        'Re-check: user became active after gate passed'
      );
    }
    return this.pass();
  }

  private fail(reason: GateReason, detail: string): GateResult {
    return { passed: false, reason, detail };
  }
  private pass(): GateResult {
    return { passed: true };
  }
}
