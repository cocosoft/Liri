// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * AgentRunLedger — 子代理运行台账（O2/O3/O10a 的**单一所有者**）
 *
 * 背景（方案 A2）：原台账由 `AgentTool.activeAgents` 直接读写 + `cleanupCompletedAgents()`
 * 全表扫描清理，形成两类风险 ——
 * ① `this.activeAgents.get(agentId)!.status = …` 的**非空断言**在条目已被清理时抛 TypeError；
 * ② 全表扫描会顺手删掉**别的在途路径**的条目 ⇒ 其后续 `get()!` 抛错。
 * Bun/TS 无线程竞态，真实成因是 `await` 让出造成的**交错（interleaving）**。
 *
 * 设计约束（迁移的是**约束**，不是别处的代码形态）：
 * 1. **单一所有者**：登记 / 置态 / 注销 / 查询四类操作只经本类；
 * 2. **临界区不含 `await`**：本类全部方法为同步块 ⇒ 无让出点 ⇒ 交错不可能发生；
 * 3. **局部化注销**：结算只注销**自己**那一条（替代全表扫描）；
 * 4. **两段式**：非终态留在 `active`（占用并发额度）；终态移入 `recent`（仅供归因，
 *    CAP 默认 200，超出按写入顺序淘汰最旧）；
 * 5. **终态幂等**：首次落定的终态不被后续上报改写（防"工作已完成、收尾组装抛错"被反向写成失败）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { getRequestPrincipalKey } from '@openliri/kernel/identity/requestScope.js';
import type { AgentType } from './types';

const logger = getLogger('tools:AgentTool:AgentRunLedger');

/**
 * 子代理运行状态（O10a③ 补 `cancel_requested`）。
 *
 * `running` / `cancel_requested` 为**非终态**（占用并发额度、条目留在活跃表）；
 * `completed` / `failed` 为**终态**（结算后移入归因表）。
 * 取消受理后**不得直接写 `failed`** —— 失败意为"确定没跑成"，而取消受理只表示
 * "请求已受理、正在下一个安全边界收敛"，此前可能已产生副作用。
 */
export type AgentRunStatus =
  | 'running'
  | 'cancel_requested'
  | 'completed'
  | 'failed';

/** Agent 运行台账状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const AGENT_RUN_TRANSITIONS: Record<AgentRunStatus, AgentRunStatus[]> = {
  running: ['cancel_requested', 'completed', 'failed'],
  cancel_requested: ['cancel_requested', 'completed', 'failed'],
  completed: [],
  failed: [],
};

/** 台账内部条目（含控制面专有字段，不外泄给查询方） */
export interface AgentRunEntry {
  id: string;
  name: string;
  type: AgentType;
  startTime: number;
  /** issue #1057：终态落定时间（settle 时写入；活跃态缺省） */
  endTime?: number;
  status: AgentRunStatus;
  /** 归属父会话（O10a：控制面按会话校验归属用） */
  sessionId?: string;
  /**
   * 请求身份归属键（issue #394）：仅用于活跃投影按租户/身份过滤，
   * 不进入 `AgentRunView` 对外投影。
   */
  ownerKey?: string;
  /**
   * P1-C（2026-09-21）：占用的**并发槽位数**。
   *
   * 单代理路径恒为 1；并行批次按 worker 数占位 —— 批次登记时 worker 数尚不可知，
   * 故开工前由 `setWeight` 校准。修复前 N 个 worker 只按 1 计额度。
   */
  weight?: number;
  /**
   * M-5b（2026-09-25）：**终态副作用**（磁盘落盘 + yield 结算通知）的幂等标记。
   *
   * 与 `status` 分开的理由：终态可由**两个**层落定 —— 引擎在 `execute()` 出口先行
   * `settle()`（`SubAgentEngine.endRun`），`AgentTool.settleRun()` 随后补副作用。
   * 若副作用以"本次 `settle()` 是否发生迁移"为闸门，则引擎路径上落盘与通知会被静默跳过。
   */
  terminalSideEffectsDone?: boolean;
  /**
   * 注册表 `agentId`（2026-11-21，`agent-load-routing.md` §7「仍未做」1）。
   *
   * run 的 `id` 是**运行标识**（`createAgentId` 生成），与注册表里的稳定 `agentId` 不是一回事
   * —— 只有后者才能把在跑数按 agent 聚合。登记时通常尚不知道（描述符解析发生在准入之后），
   * 故由 `setRegistryAgentId()` 在解析命中「运行时注册表」来源后补写。
   */
  registryAgentId?: string;
  /**
   * DB 角色 `agentId`（issue #272）：仅当描述符来源为 `role-store` 时补写，
   * 供控制面/Swarm 视图把 `type='custom'` 的活跃 run 关联回用户选择的角色。
   */
  roleAgentId?: string;
}

/** 对外查询投影（**不含** `sessionId` 等专有字段；每次新建，调用方改写不影响台账） */
export interface AgentRunView {
  id: string;
  name: string;
  type: AgentType;
  startTime: number;
  /** issue #1057：终态落定时间（仅终态存在；活跃态缺省） */
  endTime?: number;
  /** issue #1070：并发槽位权重（worker 行 0、单代理 1、批次按预留量） */
  weight?: number;
  status: AgentRunStatus;
  /**
   * 注册表 `agentId`（仅当来源为「运行时注册表」且已解析时出现；缺省 ⇒ 不写该键）。
   *
   * 负载路由据此把在跑数**按 agent 聚合**（`collectAgentLoads`），不能拿运行 `id` 代替。
   */
  registryAgentId?: string;
  /** DB 角色 `agentId`（仅 role-store 来源出现；缺省不写该键） */
  roleAgentId?: string;
}

/** 默认归因保留上限 */
export const DEFAULT_RECENT_CAP = 200;

/**
 * 0b（2026-09-22，M-9）：额度预留句柄（RAII）。
 *
 * 承载"**释放义务**"——`boolean` 形态的判定天生无法携带该义务（修复前
 * `checkConcurrencyLimit()` 与 `register()` 是两次独立调用，中间抛错/提前 return
 * 只能依赖后续 `settle()` 被调到 ⇒ 计数泄漏）。
 */
export interface AgentRunReservation {
  id: string;
  /** 释放预留：**委托 `settle()`**（终态幂等），禁止独立计数器（见 `tryReserve`） */
  release(): void;
}

/** 终态集合（落定后**不可改写**，见 `canTransition`） */
const TERMINAL_STATUSES: ReadonlySet<AgentRunStatus> = new Set([
  'completed',
  'failed',
]);

/** 是否终态（`completed` / `failed`；`running` / `cancel_requested` 为非终态） */
export function isTerminalStatus(
  status: AgentRunStatus
): status is 'completed' | 'failed' {
  return TERMINAL_STATUSES.has(status);
}

/**
 * 运行状态机（B3 显式化 —— 原为"隐含在若干 if 里"）
 *
 * ```
 *                register()
 *                    │
 *                    ▼
 *               ┌ running ┐ ── requestCancel() ──▶ ┌──────────────────┐
 *               │         │                        │ cancel_requested │ 非终态
 *               └────┬────┘ ◀── 不可逆 ───────────  └─────────┬────────┘ （占并发槽位）
 *                    │            settle()                    │ settle()
 *                    ▼                                        ▼
 *               ┌───────────┐  终态：不可再迁移（幂等）  ┌────────┐
 *               │ completed │ ◀──────────────────────▶ │ failed │
 *               └───────────┘                          └────────┘
 * ```
 *
 * **合法迁移**：`running → cancel_requested`、`running | cancel_requested → completed | failed`。
 * **非法迁移**：终态 → 任何（幂等保护，防"已完成被反向写成失败"）、
 * `cancel_requested → running`（取消**不可撤销** —— 撤销会让"已受理"的语义撒谎）。
 */
export function canTransition(
  from: AgentRunStatus,
  to: AgentRunStatus
): boolean {
  return (AGENT_RUN_TRANSITIONS[from] ?? []).includes(to);
}

/**
 * P2-6（2026-09-25）：Agent run 台账的**判据面**契约。
 *
 * 所有"是否有在飞 run / 归属是谁 / 当前状态"的判定都必须经此面 —— P0-3 收敛后事实源已唯一
 * （内存台账），本接口把该结论**由类型表达**（而非靠注释约定），使消费方可被桩化/替换。
 */
export interface AgentRunFactsPort {
  isLive(status: AgentRunStatus): boolean;
  hasLiveRunsForSession(sessionId: string): boolean;
  liveCount(): number;
  recentCount(): number;
  view(agentId: string, ownerKey?: string): AgentRunView | undefined;
  viewActive(agentId: string): AgentRunView | undefined;
  listActive(ownerKey?: string): AgentRunView[];
  ownerSessionId(agentId: string): string | undefined;
}

/**
 * P2-6：台账的**变更面**契约（注册 / 额度预留 / 取消受理 / 终态收敛）。
 *
 * **参数与返回值均引用实现签名**（`Parameters<…>` / `ReturnType<…>`）⇒ 契约与实现不可能漂移。
 * （实施中发现：手写返回值会漏掉可空性，如 `tryReserve` 在额度不足时返回 `null`。）
 */
export interface AgentRunMutatePort {
  register(
    params: Parameters<AgentRunLedger['register']>[0]
  ): ReturnType<AgentRunLedger['register']>;
  tryReserve(
    params: Parameters<AgentRunLedger['tryReserve']>[0]
  ): ReturnType<AgentRunLedger['tryReserve']>;
  ensureCoveredRun(
    params: Parameters<AgentRunLedger['ensureCoveredRun']>[0]
  ): ReturnType<AgentRunLedger['ensureCoveredRun']>;
  requestCancel(agentId: string): ReturnType<AgentRunLedger['requestCancel']>;
  settle(
    agentId: string,
    status: 'completed' | 'failed'
  ): ReturnType<AgentRunLedger['settle']>;
  claimTerminalSideEffects(
    agentId: string
  ): ReturnType<AgentRunLedger['claimTerminalSideEffects']>;
  /**
   * 补写注册表 `agentId`（描述符解析命中「运行时注册表」后调用；幂等）。
   * @returns 该 run 是否存在于活跃/归因表（已淘汰 ⇒ `false`）
   */
  setRegistryAgentId(
    agentId: string,
    registryAgentId: string
  ): ReturnType<AgentRunLedger['setRegistryAgentId']>;
  /** 补写 DB 角色 `agentId`（issue #272；幂等） */
  setRoleAgentId(
    agentId: string,
    roleAgentId: string
  ): ReturnType<AgentRunLedger['setRoleAgentId']>;
}

/** P2-6：消费方统一依赖的台账契约（判据面 + 变更面） */
export type AgentRunLedgerPort = AgentRunFactsPort & AgentRunMutatePort;

export class AgentRunLedger implements AgentRunLedgerPort {
  private active = new Map<string, AgentRunEntry>();
  private recent = new Map<string, AgentRunEntry>();
  /**
   * R1 修复（2026-09-25）：**终态副作用欠账表**（键 = agentId）——不随 `recent` CAP 淘汰。
   *
   * 为什么需要：`settle()` 落终态与 `AgentTool.settleRun()` 调 `claimTerminalSideEffects()`
   * 之间隔着**调用方的 `await`**（teammate 注销 / token 汇聚 / 事件 emit）。修复前认领只查
   * `active ?? recent`，一旦该窗口内 `recent` 溢出把条目整条淘汰，认领返回 `null`
   * ⇒ **磁盘行永久 `running` + yield 结算通知静默跳过**（与 M-5 同症候的残余变体，
   * 成因从"守卫短路"换成"归因表容量淘汰"）。
   *
   * 生命周期：终态首次落定时写入；**认领时删除**（一条出口）⇒ 正常路径下几乎即刻清空，
   * 仅"结算已发生但从未被认领"的异常路径会留下残留（此类残留正是需要被修的东西，
   * 不应因容量淘汰而被静默丢弃）。
   */
  private unclaimedSideEffects = new Map<
    string,
    { status: 'completed' | 'failed'; sessionId?: string }
  >();

  constructor(private readonly recentCap: number = DEFAULT_RECENT_CAP) {}

  /** 该状态是否**占用运行槽位**（取消受理后引擎尚未收敛 ⇒ 额度不得提前释放） */
  isLive(status: AgentRunStatus): boolean {
    return status === 'running' || status === 'cancel_requested';
  }

  /** 登记新 run（同步） */
  register(params: {
    id: string;
    name: string;
    type: AgentType;
    startTime?: number;
    sessionId?: string;
    /**
     * 注册表 `agentId`（可选）。解析前通常未知 ⇒ 缺省不写，解析后由 `setRegistryAgentId` 补。
     */
    registryAgentId?: string;
    /**
     * R2（2026-09-21）：准入驻位数（默认 1；并行批次 = worker 数）。
     *
     * 由 `executeGuard` 在**准入判定**时算出并经 `beginRun` 传入 —— 即"准入即预留"。
     * （修复前批次先以 1 通过准入、再靠 `setWeight` 事后校准，是可被并发批次累加突破的缺口。）
     */
    weight?: number;
  }): AgentRunEntry {
    const entry: AgentRunEntry = {
      id: params.id,
      name: params.name,
      type: params.type,
      startTime: params.startTime ?? Date.now(),
      status: 'running',
      sessionId: params.sessionId,
      ownerKey: getRequestPrincipalKey(),
      registryAgentId: params.registryAgentId,
      // 非法值（NaN / ≤0）一律折回 1，避免污染 `liveCount`
      weight: AgentRunLedger.normalizeWeight(params.weight),
    };
    this.active.set(entry.id, entry);
    return entry;
  }

  /**
   * 权重归一 —— 登记与预留**同源**（避免"判定按一个口径、占位按另一个口径"）。
   * 非法值（`undefined` / NaN / ≤0）一律折回 1；(0,1) 正小数向下取整后同样下限 1
   * （issue #637：此前被折成 0，`tryReserve` 判定按 0 放行且 `register` 记录 0 占位，
   * 绕过并发上限）。
   */
  private static normalizeWeight(value?: number): number {
    return value !== undefined && Number.isFinite(value) && value > 0
      ? Math.max(1, Math.floor(value))
      : 1;
  }

  /**
   * 0b（2026-09-22，M-9）：**RAII 预留** —— 准入判定与占位在**同一次同步调用**内完成。
   *
   * 修复前 `checkConcurrencyLimit()` 返回 `boolean`（纯判定），与 `register()` 分离：
   * 登记路径一旦抛错或提前 return，递减只能依赖后续 `settle()` 被调到 ⇒ **计数泄漏**。
   * 返回的 guard 承载释放义务，且 `release()` **委托 `settle()`**（终态幂等）——
   * 满足该前提时 M-9 与 M-1 **正交**（M-9 管 whether、M-1 管 when）；
   * ❌ **禁止**把 `release()` 实现成独立计数器自减：那会在 `cancel_requested` 期间
   * 提前释放槽位，正是 M-1 要消灭的行为（`isLive` 刻意把 `cancel_requested` 算作 live）。
   *
   * @returns 超限返回 `null`（调用方**不得**登记）；否则返回已登记的 guard
   */
  tryReserve(params: {
    id: string;
    name: string;
    type: AgentType;
    startTime?: number;
    sessionId?: string;
    /** 注册表 `agentId`（可选；同 `register`） */
    registryAgentId?: string;
    weight: number;
    /** 并发上限（由调用方配置提供 —— 台账不自持配置） */
    limit: number;
  }): AgentRunReservation | null {
    // issue #2375：limit 非法值 fail-closed，不得因 NaN 比较恒 false 绕过上限
    if (
      typeof params.limit !== 'number' ||
      !Number.isFinite(params.limit) ||
      params.limit < 1
    ) {
      return null;
    }
    const limit = Math.max(1, Math.floor(params.limit));
    const weight = AgentRunLedger.normalizeWeight(params.weight);
    // issue #2376：重复 id 不得覆盖活跃 run
    if (this.active.has(params.id)) return null;
    if (this.liveCount() + weight > limit) return null;
    const entry = this.register({
      id: params.id,
      name: params.name,
      type: params.type,
      startTime: params.startTime,
      sessionId: params.sessionId,
      registryAgentId: params.registryAgentId,
      weight,
    });
    return {
      id: entry.id,
      release: (): void => {
        // 委托 settle：条目仍非终态时才收敛 ⇒ 已由 `settleRun` 正常结算的路径为 no-op
        this.settle(entry.id, 'failed');
      },
    };
  }

  /**
   * 0a（2026-09-22 单一事实源收敛）：登记**已被预留覆盖**的 run —— 不额外占额度。
   *
   * 场景：并行批次在准入时已按 `plannedWeight`（≈ worker 数）一次性占位
   * （`AgentTool.beginRun` 传 `weight`），故批内 worker **不得**再次计入
   * `liveCount()`（否则同一批额度翻倍）。但"存续/归属"判据必须能看见 worker ——
   * 修复前 worker 只登记在 `SubAgentEngine.activeAgents`，台账看不见 ⇒ 同一 run
   * 在两层可见性不一致（M-0 母根因）。
   *
   * 幂等：`active` 已命中时**只补缺失的 `sessionId`**，不覆盖已有 `weight` / `status`
   * （保证"准入即预留"的槽位数不被引擎侧登记冲掉）。
   */
  ensureCoveredRun(params: {
    id: string;
    name: string;
    type: AgentType;
    startTime?: number;
    sessionId?: string;
  }): AgentRunEntry {
    const existing = this.active.get(params.id);
    if (existing) {
      if (!existing.sessionId && params.sessionId) {
        existing.sessionId = params.sessionId;
      }
      if (!existing.ownerKey) {
        existing.ownerKey = getRequestPrincipalKey();
      }
      return existing;
    }
    const entry: AgentRunEntry = {
      id: params.id,
      name: params.name,
      type: params.type,
      startTime: params.startTime ?? Date.now(),
      status: 'running',
      sessionId: params.sessionId,
      ownerKey: getRequestPrincipalKey(),
      // 0 = 由调用方的批次预留覆盖；`liveCount()` 按其累加 ⇒ 加 0，不重复计额度
      weight: 0,
    };
    this.active.set(entry.id, entry);
    return entry;
  }

  /**
   * 0a：该会话是否仍有**非终态** run（**含并行批次 worker**）。
   *
   * 控制面"是否仍应等待"的**单一谓词** —— `SubAgentEngine.hasActiveAgentForSession`
   * 与 `YieldResumer` 的 `hasActiveRuns` 共用本方法，禁止引擎自持第二套判据
   * （修复前引擎按自持 Map 作答，且 worker 不在台账 ⇒ 两套口径）。
   */
  hasLiveRunsForSession(sessionId: string): boolean {
    for (const agent of this.active.values()) {
      if (agent.sessionId === sessionId && this.isLive(agent.status)) {
        return true;
      }
    }
    return false;
  }

  /** 当前占用的**总槽位数**（并发上限判定用；并行批次按 worker 数占位） */
  liveCount(): number {
    let count = 0;
    for (const agent of this.active.values()) {
      if (this.isLive(agent.status)) count += agent.weight ?? 1;
    }
    return count;
  }

  /**
   * 受理取消（O10a③）：落 `cancel_requested` **中间态**，终态由执行路径落定。
   *
   * @returns 该条目此前是否占用运行槽位（幂等：已受理时重复调用仍返回 true）
   */
  requestCancel(agentId: string): boolean {
    const agent = this.active.get(agentId);
    if (!agent || !this.isLive(agent.status)) return false;
    if (canTransition(agent.status, 'cancel_requested')) {
      agent.status = 'cancel_requested';
    }
    return true;
  }

  /**
   * 落终态并**就地**注销（O2 的核心）。
   *
   * 同步临界区：置态 → 移入归因表 → 从活跃表删除，全程无 `await`。
   *
   * @returns 是否发生了状态迁移（幂等：重复上报或条目不存在均为 false）
   */
  settle(agentId: string, status: 'completed' | 'failed'): boolean {
    const agent = this.active.get(agentId);
    if (!agent) {
      logger.debug('settle 跳过：条目已不在活跃表', { agentId, status });
      return false;
    }
    if (!canTransition(agent.status, status)) {
      logger.debug('settle 被状态机拒绝：非法迁移（终态不可改写）', {
        agentId,
        from: agent.status,
        to: status,
      });
      return false;
    }

    agent.status = status;
    agent.endTime = Date.now();
    this.active.delete(agentId);
    this.recent.set(agentId, agent);
    // R1 修复（2026-09-25）：终态**首次落定**即把"待认领的副作用事实"记入**不随归因表淘汰**的
    // 欠账表（见 `unclaimedSideEffects`）。归因表 CAP 淘汰语义保持不变（仍按写入顺序淘汰最旧）。
    this.unclaimedSideEffects.set(agentId, {
      status,
      sessionId: agent.sessionId,
    });
    while (this.recent.size > this.recentCap) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
    return true;
  }

  /**
   * M-5b（2026-09-25）：**认领**该 run 的终态副作用（磁盘落盘 + yield 结算通知）——
   * 与 `settle()` **分离**的幂等闸门。
   *
   * 为什么必须分离：终态可由两层落定 —— 引擎先（`SubAgentEngine.endRun` → `settle()`），
   * `AgentTool.settleRun()` 后（落盘 + 通知）。修复前 `settleRun` 以 `settle()` 的返回值为
   * 闸门 ⇒ 引擎路径上 `settle()` 必然返回 `false`（条目已移入归因表），于是**落盘与通知
   * 双双被静默跳过**：磁盘行永久停在 `running`、该会话的 yield 永不收敛（M-5 的"唯一入口"
   * 在运行时被前置换态短路）。
   *
   * 同步临界区（无 `await`）⇒ 认领与读事实不可能被交错拆开。
   *
   * R1（2026-09-25）：条目已被归因表 CAP 淘汰时，改由**欠账表**（`unclaimedSideEffects`，
   * 不随淘汰消失）作答 —— 见该字段注释。
   *
   * @returns **首次**认领时返回该 run 的终态事实；非终态（含同 id 在飞的新 run）/
   * 条目已淘汰且无欠账 / 已认领过 ⇒ `null`
   */
  claimTerminalSideEffects(agentId: string): {
    /** 台账落的终态（**唯一答案** —— 引擎可能已先行落定，且终态不可改写） */
    status: 'completed' | 'failed';
    /** 该 run 的归属会话（结算前取用，`settle()` 之后活跃表已无此条目） */
    sessionId?: string;
  } | null {
    const agent = this.active.get(agentId) ?? this.recent.get(agentId);
    // 已认领（条目仍在表内）⇒ 幂等返回 null
    if (agent?.terminalSideEffectsDone) return null;
    if (agent) {
      // 同 id 存在**在飞的新 run**（active 且非终态）⇒ 本次调用不属于它，且欠账表里可能是
      // 上一轮同 id run 的事实：一律不认领（否则会把新 run 的认领闸门误标为已完成 ⇒
      // 新 run 的磁盘落盘与 yield 通知被跳过）
      if (!isTerminalStatus(agent.status)) return null;
      agent.terminalSideEffectsDone = true;
      this.unclaimedSideEffects.delete(agentId);
      return { status: agent.status, sessionId: agent.sessionId };
    }
    // R1 修复（2026-09-25）：条目已被归因表 CAP 淘汰 ⇒ 认领**欠账表**中的结算事实
    // （修复前只查 `active ?? recent`，淘汰即静默丢失"磁盘落盘 + yield 通知"）
    const owed = this.unclaimedSideEffects.get(agentId);
    if (!owed) return null;
    this.unclaimedSideEffects.delete(agentId);
    return owed;
  }

  /**
   * 补写注册表 `agentId`（描述符解析命中「运行时注册表」后调用）。
   *
   * **为什么不在 register 一次写全**：准入（`tryReserve`）发生在描述符解析**之前**，
   * 此刻还不知道用户选的是不是注册表 agent；强行提前解析会把"准入即预留"拆成两步
   * （正是 M-9 修复过的问题）。故解析成功后**幂等补写**，供负载聚合按 agent 归并。
   *
   * @returns 该 run 是否仍在活跃/归因表（已被 CAP 淘汰 ⇒ `false`，不抛错）
   */
  setRegistryAgentId(agentId: string, registryAgentId: string): boolean {
    const entry = this.active.get(agentId) ?? this.recent.get(agentId);
    if (!entry) return false;
    entry.registryAgentId = registryAgentId;
    return true;
  }

  /** 补写 DB 角色 `agentId`（描述符命中 role-store 后调用；幂等） */
  setRoleAgentId(agentId: string, roleAgentId: string): boolean {
    const entry = this.active.get(agentId) ?? this.recent.get(agentId);
    if (!entry) return false;
    entry.roleAgentId = roleAgentId;
    return true;
  }

  /** 活跃条目投影（无命中返回 undefined） */
  viewActive(agentId: string): AgentRunView | undefined {
    const agent = this.active.get(agentId);
    return agent ? AgentRunLedger.toView(agent) : undefined;
  }

  /**
   * O10a①：该 run 的**归属会话**——仅供**所有权校验**使用。
   *
   * 刻意不走 `viewActive()` 投影（O10a② 要求查询面**不外泄** `sessionId`）：
   * 控制面需要一个"所有权原语"，而非把专有字段暴露给查询方。
   */
  ownerSessionId(agentId: string): string | undefined {
    return this.active.get(agentId)?.sessionId;
  }

  /** 活跃 → 归因表的查询投影（结算后仍可作答，O2-4；#2022 传 ownerKey 时做租户作用域校验） */
  view(agentId: string, ownerKey?: string): AgentRunView | undefined {
    const agent = this.active.get(agentId) ?? this.recent.get(agentId);
    if (!agent) return undefined;
    if (ownerKey !== undefined && agent.ownerKey !== ownerKey) return undefined;
    return AgentRunLedger.toView(agent);
  }

  /** 活跃条目列表（每项为新建投影对象；传 ownerKey 时仅返回该身份归属项） */
  listActive(ownerKey?: string): AgentRunView[] {
    const entries = Array.from(this.active.values());
    const scoped =
      ownerKey === undefined
        ? entries
        : entries.filter((entry) => entry.ownerKey === ownerKey);
    return scoped.map(AgentRunLedger.toView);
  }

  /** 归因表当前条目数（供测试与观测） */
  recentCount(): number {
    return this.recent.size;
  }

  private static toView(agent: AgentRunEntry): AgentRunView {
    return {
      id: agent.id,
      name: agent.name,
      type: agent.type,
      startTime: agent.startTime,
      ...(agent.endTime !== undefined ? { endTime: agent.endTime } : {}),
      weight: agent.weight ?? 1,
      status: agent.status,
      // 缺省不写该键（避免把"来源不是注册表/role-store"误读成空 agentId）
      ...(agent.registryAgentId
        ? { registryAgentId: agent.registryAgentId }
        : {}),
      ...(agent.roleAgentId ? { roleAgentId: agent.roleAgentId } : {}),
    };
  }
}

/**
 * 进程内共享台账（O15：单一所有者必须**跨实例**成立）。
 *
 * 背景（N6）：台账原为 `AgentTool` 的**实例字段**，而 `AgentTool` 有多个构造点
 * （`ToolManager` 的 loader、`Coordinator`、`getAllBaseTools()`）⇒ "能否再开一个"
 * 只按单实例计数、"是否仍需等待"却按全局会话判定，两套口径并存。
 * 与 `getSubAgentEngine()` / `getAgentRunStore()` 对齐为模块级单例。
 */
let sharedLedger: AgentRunLedger | null = null;

/** 共享台账（所有 `AgentTool` 实例共用同一个所有者） */
export function getAgentRunLedger(): AgentRunLedger {
  if (!sharedLedger) {
    sharedLedger = new AgentRunLedger();
  }
  return sharedLedger;
}

/** 仅测试使用：丢弃共享台账实例，避免用例间状态串味（生产路径不得调用） */
export function resetAgentRunLedger(): void {
  sharedLedger = new AgentRunLedger();
}
