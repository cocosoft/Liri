// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * WorkerSlotManager — 最小 worker 槽位管理（O1-2）
 *
 * 语义（借鉴 DSH superagent `WorkerSlots`，遵守 Liri 权限/沙箱边界）：
 * - `maxWorkers` 为常规 worker 任务并发上限，可按 `projectMaxWorkers` 再设项目级上限；
 * - **人类消息额外 1 槽**：human 请求可用 `maxWorkers + 1`（项目级 `projectMaxWorkers + 1`）总槽位，
 *   因此即使常规任务占满，人类唤醒仍可立即进入执行；
 * - 排队按 **human 优先 → 先进先出** 顺序唤醒，避免新任务把人类交互堵在队尾；
 * - 纯内存调度器（单进程）；`release` 返回本次被唤醒并授予的租约，供调用方推进持久化状态。
 */

export type WorkerSlotPriority = 'human' | 'worker';

export interface WorkerSlotConfig {
  /** 常规 worker 全局并发上限（human 额外 +1 槽） */
  maxWorkers: number;
  /** 可选：项目级常规并发上限（human 项目级额外 +1 槽） */
  projectMaxWorkers?: number;
}

export interface WorkerSlotRequest {
  /** 租约 id（通常等于 assignmentId；同 id 重复请求幂等） */
  leaseId: string;
  workItemId: string;
  projectId?: string;
  priority?: WorkerSlotPriority;
}

export interface WorkerSlotLease {
  leaseId: string;
  workItemId: string;
  projectId?: string;
  priority: WorkerSlotPriority;
  /** 该租约是否占用了「人类额外槽」（授予时常规槽已满） */
  humanReserve: boolean;
}

export type WorkerSlotAcquireResult =
  | { granted: true; lease: WorkerSlotLease }
  | { granted: false; queued: true; position: number; reason: 'capacity' };

export interface WorkerSlotSnapshot {
  activeTotal: number;
  activeNormal: number;
  activeHuman: number;
  queuedNormal: number;
  queuedHuman: number;
  maxWorkers: number;
  projectMaxWorkers: number | null;
}

function normalizePositive(value: number | undefined, fallback?: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  if (fallback !== undefined) return fallback;
  return 1;
}

export class WorkerSlotManager {
  private readonly maxWorkers: number;
  private readonly projectMaxWorkers: number | null;
  private readonly leases = new Map<string, WorkerSlotLease>();
  private readonly queue: WorkerSlotRequest[] = [];

  constructor(config: WorkerSlotConfig) {
    this.maxWorkers = normalizePositive(config.maxWorkers, 1);
    this.projectMaxWorkers =
      config.projectMaxWorkers !== undefined
        ? normalizePositive(config.projectMaxWorkers, 1)
        : null;
  }

  private activeCount(filter?: {
    priority?: WorkerSlotPriority;
    projectId?: string;
  }): number {
    let count = 0;
    for (const lease of this.leases.values()) {
      if (filter?.priority && lease.priority !== filter.priority) continue;
      if (filter?.projectId && lease.projectId !== filter.projectId) continue;
      count++;
    }
    return count;
  }

  private canGrant(req: WorkerSlotRequest, priority: WorkerSlotPriority): boolean {
    const totalActive = this.leases.size;
    const projectId = req.projectId;
    const projectActive = projectId
      ? this.activeCount({ projectId })
      : 0;
    const projectNormal = projectId
      ? this.activeCount({ projectId, priority: 'worker' })
      : 0;
    const normalActive = this.activeCount({ priority: 'worker' });

    if (priority === 'human') {
      // 人类额外 1 槽：总活跃 ≤ maxWorkers + 1（项目级 ≤ projectMaxWorkers + 1）
      if (totalActive >= this.maxWorkers + 1) return false;
      if (
        this.projectMaxWorkers !== null &&
        projectId &&
        projectActive >= this.projectMaxWorkers + 1
      ) {
        return false;
      }
      return true;
    }

    // 常规任务：受 maxWorkers 常规槽、总槽上限（含 1 个人类额外槽）与项目级上限约束
    if (totalActive >= this.maxWorkers + 1) return false;
    if (normalActive >= this.maxWorkers) return false;
    if (
      this.projectMaxWorkers !== null &&
      projectId &&
      (projectActive >= this.projectMaxWorkers + 1 ||
        projectNormal >= this.projectMaxWorkers)
    ) {
      return false;
    }
    return true;
  }

  private grant(req: WorkerSlotRequest, priority: WorkerSlotPriority): WorkerSlotLease {
    const totalBefore = this.leases.size;
    const lease: WorkerSlotLease = {
      leaseId: req.leaseId,
      workItemId: req.workItemId,
      ...(req.projectId ? { projectId: req.projectId } : {}),
      priority,
      humanReserve: priority === 'human' && totalBefore >= this.maxWorkers,
    };
    this.leases.set(lease.leaseId, lease);
    return lease;
  }

  /** 尝试立即获取槽位；无可用容量 ⇒ null（不入队） */
  tryAcquire(req: WorkerSlotRequest): WorkerSlotLease | null {
    const existing = this.leases.get(req.leaseId);
    if (existing) return existing;
    const priority = req.priority ?? 'worker';
    if (!this.canGrant(req, priority)) return null;
    return this.grant(req, priority);
  }

  /** 申请槽位；无容量则入队（human 优先 → FIFO） */
  request(req: WorkerSlotRequest): WorkerSlotAcquireResult {
    const existing = this.leases.get(req.leaseId);
    if (existing) return { granted: true, lease: existing };
    const lease = this.tryAcquire(req);
    if (lease) return { granted: true, lease };
    const queued = this.queue.findIndex((q) => q.leaseId === req.leaseId);
    if (queued >= 0) {
      return {
        granted: false,
        queued: true,
        position: queued + 1,
        reason: 'capacity',
      };
    }
    this.queue.push({ ...req, priority: req.priority ?? 'worker' });
    return {
      granted: false,
      queued: true,
      position: this.queue.length,
      reason: 'capacity',
    };
  }

  /** 释放租约并唤醒队列中可授予的请求（human 优先 → FIFO）；返回本次新授予的租约 */
  release(leaseId: string): WorkerSlotLease[] {
    if (!this.leases.has(leaseId)) return [];
    this.leases.delete(leaseId);
    return this.drainQueue();
  }

  private drainQueue(): WorkerSlotLease[] {
    const granted: WorkerSlotLease[] = [];
    // 稳定排序：human 优先，其次保持入队顺序
    this.queue.sort((a, b) => {
      const pa = a.priority === 'human' ? 0 : 1;
      const pb = b.priority === 'human' ? 0 : 1;
      return pa - pb;
    });
    let progressed = true;
    while (progressed && this.queue.length > 0) {
      progressed = false;
      for (let i = 0; i < this.queue.length; i++) {
        const req = this.queue[i]!;
        const priority = req.priority ?? 'worker';
        if (this.canGrant(req, priority)) {
          const lease = this.grant(req, priority);
          granted.push(lease);
          this.queue.splice(i, 1);
          i--;
          progressed = true;
        }
      }
    }
    return granted;
  }

  /** 取消排队（尚未授予的请求）；返回是否移除 */
  cancelQueued(leaseId: string): boolean {
    const index = this.queue.findIndex((q) => q.leaseId === leaseId);
    if (index < 0) return false;
    this.queue.splice(index, 1);
    return true;
  }

  /** 当前活跃租约快照（只读） */
  getLease(leaseId: string): WorkerSlotLease | undefined {
    return this.leases.get(leaseId);
  }

  snapshot(): WorkerSlotSnapshot {
    return {
      activeTotal: this.leases.size,
      activeNormal: this.activeCount({ priority: 'worker' }),
      activeHuman: this.activeCount({ priority: 'human' }),
      queuedNormal: this.queue.filter((q) => (q.priority ?? 'worker') === 'worker')
        .length,
      queuedHuman: this.queue.filter((q) => q.priority === 'human').length,
      maxWorkers: this.maxWorkers,
      projectMaxWorkers: this.projectMaxWorkers,
    };
  }

  /** 清空运行态（进程重启后的内存态复位；不影响持久派工记录） */
  reset(): void {
    this.leases.clear();
    this.queue.length = 0;
  }
}
