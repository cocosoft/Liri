/**
 * TaskOrchestrator 计划基础基类（P3-3 #1824/#1828 自 TaskOrchestrator.ts 抽出）
 */
import { join } from 'path';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import type {
  ISnapshotCapable,
  SnapshotFreezeScope,
  SnapshotHandle,
} from '@openliri/infra/utils/toolContract/Tool';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  unlinkSync,
} from 'fs';
import { taskRegistry } from './TaskRegistry';
import { getRuntimeConfig } from '@openliri/infra/config';
import {
  parseSuccessCriteria,
  type SuccessCriteria,
} from '@shared/utils/successCriteria';
import { NoteTask } from '@openliri/tasks/NoteTask';
import { TaskStatus } from './types';
import { OrchestrationEventType as OrchEvent } from '@modules/agent';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
import {
  auditPlanCreated,
  auditPlanStatusChange,
} from './plan/planStatusAudit';
import {
  safePublish,
  generateStepId,
  PLANS_DIR,
  STEP_STATUS_PENDING,
  STEP_STATUS_RUNNING,
} from './taskOrchestratorSupport';
import type { PlanStep, Plan, PlanProgress } from './taskOrchestratorSupport';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tasks:TaskOrchestrator');

export class TaskOrchestratorPlanBase implements ISnapshotCapable {
  /** U-14：可挂起能力标记（字面量 true；探测见 `isSnapshotCapable()`） */
  readonly snapshotCapable = true as const;

  protected plans: Map<string, Plan> = new Map();
  protected initialized = false;
  /** stepId → Plan 索引，O(1) 查找替代 O(n²) 遍历 */
  protected stepIndex: Map<string, Plan> = new Map();
  /** 进度事件节流：记录每个 plan 上次发射时间，防止事件风暴 */
  protected lastProgressEmit: Map<string, number> = new Map();
  /** 计划持久化目录，默认用户数据目录；测试可通过 setPlansDir 指向临时目录避免污染 */
  protected plansDir: string = PLANS_DIR;
  /**
   * 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：执行循环内的**结算暂缓**集合。
   *
   * 背景：轮尾 review/decide 可能把已完成步骤重新置 pending（retry）。若步骤完成时
   * 就结算计划，就会先发 `completed`，下一轮再被 `executeAllSteps` 改回 `running`
   * —— 真机出现 `completed → running` 回退与「假完成」。
   *
   * 约定：只有 LRO 的执行循环会在 `execute` + `review` 期间置位；其余调用方
   * （PlanDrivenLoop / 手工步骤操作）不置位，行为与旧实现一致。
   */
  protected readonly settlementDeferred = new Set<string>();

  /**
   * U-14：冻结内存中的计划与步骤索引（可序列化句柄）。
   *
   * 只做**内存态**快照，不写盘、不改 `Plan` 结构；中心层只做不透明搬运。
   *
   * **按会话过滤**（阶段 1.3）：传 `scope.sessionId` 时只冻结该会话的计划 —— 挂起中心按
   * 会话挂起，全量快照在恢复时会覆盖其它仍在运行的会话。缺省保持旧的全量语义。
   */
  freezeForSuspend(scope?: SnapshotFreezeScope): SnapshotHandle {
    const sessionId = scope?.sessionId;
    const plans = [...this.plans.values()]
      .filter((p) => sessionId === undefined || p.sessionId === sessionId)
      .map((p) => JSON.parse(JSON.stringify(p)) as Plan);
    return {
      kind: 'task-orchestrator',
      version: 2,
      mode: sessionId === undefined ? 'full' : 'session',
      ...(sessionId !== undefined ? { sessionId } : {}),
      capturedAt: Date.now(),
      plans,
    };
  }

  /**
   * U-14：从快照恢复内存态计划（重建 stepIndex；不写盘，避免把冻结态误当持久化事实）。
   *
   * `mode='full'`（缺省，兼容 v1 句柄）⇒ 整体覆盖并标记已初始化；
   * `mode='session'` ⇒ **只覆盖该会话的计划**，其它计划原样保留（也不改 `initialized`，
   * 否则会跳过尚未加载的磁盘计划）。
   */
  resumeFromSnapshot(handle: SnapshotHandle): void {
    if (handle.kind !== 'task-orchestrator' || !Array.isArray(handle.plans)) {
      throw new Error('invalid task-orchestrator snapshot handle');
    }
    const plans = handle.plans as Plan[];
    const scoped = handle.mode === 'session';
    if (scoped) {
      if (
        typeof handle.sessionId !== 'string' ||
        handle.sessionId.length === 0
      ) {
        throw new Error('invalid task-orchestrator snapshot handle');
      }
      // 作用域恢复 = 该会话的计划集合**恰好**回到快照：先清掉快照之后新建的计划
      const keep = new Set(
        plans
          .filter((p) => p && p.sessionId === handle.sessionId)
          .map((p) => p.id)
      );
      for (const [planId, plan] of this.plans) {
        if (plan.sessionId === handle.sessionId && !keep.has(planId)) {
          this.dropStepIndex(planId);
          this.plans.delete(planId);
          this.lastProgressEmit.delete(planId);
        }
      }
    } else {
      this.plans.clear();
      this.stepIndex.clear();
      this.lastProgressEmit.clear();
    }
    for (const plan of plans) {
      if (!plan || typeof plan.id !== 'string') continue;
      // 作用域快照只允许恢复被冻结的那个会话（防御句柄内混入其它会话）
      if (scoped && plan.sessionId !== handle.sessionId) continue;
      const restored = JSON.parse(JSON.stringify(plan)) as Plan;
      if (scoped) this.dropStepIndex(restored.id);
      this.plans.set(restored.id, restored);
      this.buildStepIndex(restored);
    }
    // 全量快照已完整覆盖内存态 ⇒ 后续 createPlan 不应再从磁盘合并旧计划
    if (!scoped) this.initialized = true;
  }

  /**
   * 覆盖计划持久化目录（测试隔离用）
   * 将计划写入指向临时目录，避免自动化测试污染用户数据。
   * 生产代码不调用。
   */
  setPlansDir(dir: string): void {
    this.plansDir = dir;
  }

  /**
   * 从磁盘加载已持久化的计划（保留 async 签名给既有调用方）。
   *
   * U-02（2026-10-17）：内部改为**同步**加载 —— `createPlan` 等同步路径必须
   * 在创建计划前完成加载，否则加载过程会与新计划交叉（ghost 判定误杀/覆盖）。
   */
  async initialize(): Promise<void> {
    this.ensureInitializedSync();
  }

  /** 同步加载（唯一实现）：createPlan 与执行路径在入口调用。 */
  protected ensureInitializedSync(): void {
    if (this.initialized) return;
    this.initialized = true;

    if (!existsSync(this.plansDir)) {
      mkdirSync(this.plansDir, { recursive: true });
      return;
    }

    let files: string[];
    try {
      files = readdirSync(this.plansDir);
    } catch (e) {
      void handleError(e, {
        module: 'tasks:TaskOrchestrator',
        action: 'readPlansDir',
      });
      return;
    }

    const graceMs = this.resolveGhostGraceMs();
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const filePath = join(this.plansDir, file);
      try {
        const data = readFileSync(filePath, 'utf-8');
        const plan = JSON.parse(data) as Plan;
        this.plans.set(plan.id, plan);
        this.buildStepIndex(plan);
        // U-02（2026-10-17）：ghost plan 防御收窄 ——
        // ① 仅 `running` 参与（`pending` 无活跃执行方是正常态，不得加载期直接 abort）；
        // ② 必须**心跳过期**（默认 10 分钟；旧数据回退 createdAt）才判定为崩溃残留。
        const hasActiveStep = plan.steps.some((s) => s.status === 'running');
        const heartbeatMs = Date.parse(plan.lastHeartbeatAt ?? plan.createdAt);
        const stale =
          !Number.isFinite(heartbeatMs) || Date.now() - heartbeatMs > graceMs;
        if (plan.status === 'running' && !hasActiveStep && stale) {
          logger.warn(
            '恢复时终结 ghost plan（running 且心跳过期/无活跃步骤）',
            {
              planId: plan.id,
              status: plan.status,
              lastHeartbeatAt: plan.lastHeartbeatAt ?? null,
              graceMs,
              stepStatuses: plan.steps.map((s) => s.status),
            }
          );
          auditPlanStatusChange(plan, 'aborted', 'ghost_plan_recovery');
          plan.status = 'aborted';
          plan.completedAt = plan.completedAt ?? new Date().toISOString();
          this.savePlan(plan);
        }
      } catch (err) {
        // 跳过损坏的文件（非关键路径）
        void handleError(err, {
          module: 'tasks:TaskOrchestrator',
          action: 'parsePlanFile',
          context: { file },
        });
      }
    }
  }

  /** ghost 宽限期（ms）：默认 10 分钟，可用 `TASK_GOAL_GHOST_GRACE_MS` 覆盖。 */
  protected resolveGhostGraceMs(): number {
    const raw = Number(getRuntimeConfig<string>('tasks.goalGhostGraceMs'));
    return Number.isFinite(raw) && raw > 0 ? raw : 10 * 60_000;
  }

  /** 构建 stepId → Plan 索引 */
  protected buildStepIndex(plan: Plan): void {
    for (const step of plan.steps) {
      this.stepIndex.set(step.id, plan);
    }
  }

  /** U-14（阶段 1.3）：移除某计划在 `stepIndex` 中的旧映射（按会话恢复时防残留） */
  protected dropStepIndex(planId: string): void {
    for (const [stepId, plan] of this.stepIndex) {
      if (plan.id === planId) this.stepIndex.delete(stepId);
    }
  }

  /** O(1) 通过 stepId 查找所属 Plan */
  protected getPlanByStepId(stepId: string): Plan | undefined {
    return this.stepIndex.get(stepId);
  }

  protected savePlan(plan: Plan): void {
    if (!existsSync(this.plansDir)) {
      mkdirSync(this.plansDir, { recursive: true });
    }
    // U-02（2026-10-17）：任何持久化都视为一次心跳（状态推进/重试/决策均会 save）。
    plan.lastHeartbeatAt = new Date().toISOString();
    const filePath = join(this.plansDir, `plan_${plan.id}.json`);
    const tmpPath = filePath + '.tmp';
    try {
      // 原子写入：先写临时文件，再重命名，防止写一半时进程崩溃导致文件损坏
      writeFileSync(tmpPath, JSON.stringify(plan, null, 2), 'utf-8');
      const { renameSync } = require('fs');
      renameSync(tmpPath, filePath);
    } catch (err) {
      // 持久化失败不应阻塞主流程
      void handleError(err, {
        module: 'tasks:TaskOrchestrator',
        action: 'savePlan',
        context: { planId: plan.id },
      });
    }
  }

  protected deletePlanFile(planId: string): void {
    const filePath = join(this.plansDir, `plan_${planId}.json`);
    try {
      if (existsSync(filePath)) {
        unlinkSync(filePath);
      }
    } catch (err) {
      // 忽略清理失败
      void handleError(err, {
        module: 'tasks:TaskOrchestrator',
        action: 'deletePlanFile',
        context: { planId },
      });
    }
  }

  /**
   * 创建计划：接收描述 + 步骤描述列表，注册任务到 TaskRegistry
   *
   * @param description 计划描述
   * @param stepDescriptions 步骤描述数组
   * @param sessionId 会话 ID
   * @param existingTaskIds 可选：已有任务 ID 列表（当任务已被 create_task_list 工具注册时使用）
   * @param acceptanceCriteria 可选：每步的验收标准列表
   * @param workspaceId 可选：所属工作空间（项目）ID，用于项目编排面板隔离
   * @param dependsOn 可选（1-1b，2026-09-03）：每步前置依赖的步骤序号（0-based 下标），
   *   按索引与 stepDescriptions 对齐；仅允许前置序号（防环），非法引用自愈忽略。
   *   由 createPlan 转换为 stepId 引用写入 PlanStep.dependsOn。
   * @param expectedArtifacts 可选（P0-1，2026-12-08）：每步**声明**的产物路径（工作区相对），
   *   按索引与 stepDescriptions 对齐；执行器在完成前校验存在性。
   * @returns 创建的 Plan 对象
   */
  createPlan(
    description: string,
    stepDescriptions: string[],
    sessionId: string,
    existingTaskIds?: string[],
    acceptanceCriteria?: string[],
    workspaceId?: string,
    dependsOn?: number[][],
    expectedArtifacts?: string[][]
  ): Plan {
    // U-02（2026-10-17）：同步加载完成后再创建，避免与加载过程交叉。
    this.ensureInitializedSync();

    const planId = `plan_${Date.now().toString(36)}_${randomIdSuffix(4)}`;

    const otel = getOTelTracing();
    const span = otel.startSpanSafe('plan.create', {
      'plan.id': planId,
      'session.id': sessionId,
      'plan.steps': stepDescriptions.length,
    });

    const steps: PlanStep[] = stepDescriptions.map((desc, i) => {
      const taskId =
        existingTaskIds?.[i] ?? taskRegistry.registerNoteTask(desc).id;
      const stepId = generateStepId();
      return {
        id: stepId,
        description: desc,
        status: 'pending' as const,
        taskId,
        retryCount: 0,
        maxRetries: 3,
        acceptanceCriteria: acceptanceCriteria?.[i],
        // 13-P0-2：自由文本 → 结构化骨架（无有效条目 ⇒ undefined，保持旧路径）
        successCriteria: parseSuccessCriteria(acceptanceCriteria?.[i]),
        // P0-1（2026-12-08）：计划声明的产物（空数组 ⇒ 不写字段，保持旧存档形态）
        ...(expectedArtifacts?.[i]?.length
          ? { expectedArtifacts: expectedArtifacts[i] }
          : {}),
      };
    });

    // 1-1b（2026-09-03）：按序号填充 dependsOn → stepId 引用。
    // 仅允许前置序号（idx < i）且引用存在，否则自愈忽略（防自环/后置/越界/编号漂移）。
    if (dependsOn && dependsOn.length > 0) {
      for (let i = 0; i < steps.length; i++) {
        const deps = dependsOn[i];
        if (!Array.isArray(deps) || deps.length === 0) continue;
        const ids: string[] = [];
        for (const d of deps) {
          if (Number.isInteger(d) && d >= 0 && d < i && steps[d]) {
            ids.push(steps[d].id);
          } else {
            logger.debug('dependsOn 非法引用已忽略（自愈）', {
              stepIndex: i,
              depIndex: d,
              stepCount: steps.length,
            });
          }
        }
        if (ids.length > 0) steps[i].dependsOn = ids;
      }
    }

    const plan: Plan = {
      id: planId,
      description,
      steps,
      status: 'pending',
      createdAt: new Date().toISOString(),
      sessionId,
      workspaceId,
    };

    this.plans.set(planId, plan);
    // P0 修复（2026-10-17）：**新建计划也必须建 stepId→Plan 索引**。
    // 此前只有磁盘重载路径（ensureInitializedSync）调用 buildStepIndex，导致
    // 进程内新建计划的 markStepRunning/Completed/Failed/Cancelled 与 review/decide
    // 全部静默 no-op（步骤状态、checkpoint、进度、审查、恢复全线失真）。
    this.buildStepIndex(plan);
    this.savePlan(plan);
    auditPlanCreated(plan, 'plan_created');

    // 发射计划开始事件
    safePublish(OrchEvent.PLAN_START, {
      planId,
      description,
      totalSteps: steps.length,
    });

    otel.endSpanSafe(span, SpanStatusCode.OK);
    return plan;
  }

  /**
   * 获取指定计划
   */
  getPlan(planId: string): Plan | undefined {
    return this.plans.get(planId);
  }

  /**
   * 获取所有计划
   */
  getAllPlans(): Plan[] {
    return Array.from(this.plans.values());
  }

  /**
   * 获取指定工作空间（项目）下的计划
   */
  getPlansByWorkspace(workspaceId: string): Plan[] {
    return Array.from(this.plans.values()).filter(
      (p) => p.workspaceId === workspaceId
    );
  }

  /**
   * 通过会话 ID 解析所属工作空间（项目）ID
   * 从会话 metadata.workspaceId 读取；会话不存在或未关联项目时返回 undefined
   */
  async resolveWorkspaceId(sessionId: string): Promise<string | undefined> {
    if (!sessionId) return undefined;
    try {
      const { createSessionGateway } = await import('@modules/session');
      const session = await createSessionGateway().getSession(sessionId);
      return session?.metadata?.workspaceId;
    } catch (err) {
      void handleError(err, {
        module: 'tasks:TaskOrchestrator',
        action: 'resolveWorkspaceId',
        context: { sessionId },
      });
      return undefined;
    }
  }

  /**
   * 获取计划中待执行的步骤
   */
  getPendingSteps(planId: string): PlanStep[] {
    const plan = this.plans.get(planId);
    if (!plan) return [];
    return plan.steps.filter((s) => s.status === 'pending');
  }

  /**
   * D3（2026-11-14）：把**心跳过期**的 running 步骤复位为 pending（崩溃残留的可恢复语义）。
   *
   * 为什么需要：`ensureInitializedSync` 只终结"无活跃步骤"的 ghost 计划；若崩溃时正好有步骤
   * 处于 `running`，计划会永久停在 running 且无人推进。复位后才能被 `planStartupResume` 续跑。
   *
   * 安全口径：心跳仍新鲜（≤ ghost 宽限，默认 10 分钟）⇒ 一律不动（可能与在跑执行打架）。
   *
   * @returns 复位条数
   */
  resetStaleRunningSteps(planId: string, now: number = Date.now()): number {
    const plan = this.plans.get(planId);
    if (!plan) return 0;
    const heartbeatMs = Date.parse(plan.lastHeartbeatAt ?? plan.createdAt);
    const stale =
      !Number.isFinite(heartbeatMs) ||
      now - heartbeatMs > this.resolveGhostGraceMs();
    if (!stale) return 0;

    let reset = 0;
    for (const step of plan.steps) {
      if (step.status !== STEP_STATUS_RUNNING) continue;
      step.status = STEP_STATUS_PENDING;
      reset += 1;
    }
    if (reset > 0) this.savePlan(plan);
    return reset;
  }

  /**
   * D7 三期（2026-11-14）：取该会话**当前正在执行**的计划步骤（无 ⇒ `null`）。
   *
   * 供工具执行层把「文件变更」归属到具体计划/步骤（副作用流水的计划维度）。
   * 同步：内部按需从磁盘加载（与 `createPlan` 同口径）。
   */
  getRunningStepForSession(
    sessionId: string
  ): { planId: string; stepId: string } | null {
    this.ensureInitializedSync();
    for (const plan of this.plans.values()) {
      if (plan.sessionId !== sessionId) continue;
      const step = plan.steps.find((s) => s.status === STEP_STATUS_RUNNING);
      if (step) return { planId: plan.id, stepId: step.id };
    }
    return null;
  }

  /**
   * 获取计划进度
   */
  getPlanProgress(planId: string): PlanProgress | undefined {
    const plan = this.plans.get(planId);
    if (!plan) return undefined;

    const total = plan.steps.length;
    let pending = 0;
    let running = 0;
    let completed = 0;
    let failed = 0;
    let cancelled = 0;
    // 2026-12-11：完成步中"没有结论标记"（未证实达成）的条数
    let unverified = 0;

    for (const step of plan.steps) {
      switch (step.status) {
        case 'pending':
          pending++;
          break;
        case 'running':
          running++;
          break;
        case 'completed':
          completed++;
          if (step.unverified === true) unverified++;
          break;
        case 'failed':
          failed++;
          break;
        case 'cancelled':
          cancelled++;
          break;
      }
    }

    // LRO-12（2026-10-26）：进度**只由产物存在性推进** —— 与"步骤跑完了"解耦。
    //
    // 失败窗口实测：模型把步骤/待办标成完成，进度就报到 100%，但磁盘上没有任何产物
    // （用户看到"完成"却拿不到东西）。故：已有产物台账（`artifacts` 为数组）的完成步，
    // **空台账不计数**；未采集台账的路径（`undefined`，如 PlanDrivenLoop 快速路径）
    // 沿旧口径，避免把"没采集"误判成"没产物"。
    const artifactPaths = new Set<string>();
    let artifactBackedCompleted = 0;
    for (const step of plan.steps) {
      const stepArtifacts = step.artifacts;
      if (stepArtifacts) {
        for (const p of stepArtifacts) artifactPaths.add(p);
      }
      if (step.status !== 'completed') continue;
      // 未采集台账（undefined）⇒ 旧口径；采集了但为空 ⇒ 本步不推进进度
      if (stepArtifacts === undefined || stepArtifacts.length > 0) {
        artifactBackedCompleted++;
        continue;
      }
      // 2026-11-08（真机）：**有成功工具证据**的空台账完成步同样推进进度。
      // 「读回确认 / 校验」这类步骤天然不产生产物，此前被产物门永久压住 ——
      // 真机 3/3 步完成、审查 88/88/95、产物 2 个，接口仍报 `percent=67`
      // + `artifactGated=true`，与 `phase=completed` 自相矛盾。
      // 产物门的原意是拦「模型纯自述完成、什么都没做」；有成功工具调用即不属于该形态。
      if ((step.toolOutcomes?.successCount ?? 0) > 0) artifactBackedCompleted++;
      // 2026-12-05（LRO-12 reopen 条件）：**文本交付**的完成步同样推进进度 ——
      // 分析/写作/回答类步骤天然不写文件，此前被产物门永久压成 0%（真机 `pdca_mx9qluth`：
      // 纯文本步骤 1/1 完成、目标门 accepted，接口仍报 percent=0 + artifactGated=true）。
      // 该标记只由执行器在「正常收尾 + 零工具调用 + 非空最终答复」时置真，纯自述完成不置真。
      else if (step.textDeliverable === true) artifactBackedCompleted++;
    }
    const artifactCount = artifactPaths.size;

    return {
      total,
      pending,
      running,
      completed,
      failed,
      cancelled,
      percent:
        total > 0 ? Math.round((artifactBackedCompleted / total) * 100) : 0,
      artifacts: artifactCount,
      // 有完成步因"零产物"未被计入 ⇒ 进度被产物门压住（未采集台账的步骤不计入此判定）
      artifactGated: artifactBackedCompleted < completed,
      unverified,
    };
  }

  /**
   * 标记步骤为运行中，同步更新 TaskRegistry 中对应任务状态
   */
  markStepRunning(stepId: string): PlanStep | undefined {
    const plan = this.getPlanByStepId(stepId);
    if (!plan) return undefined;

    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return undefined;

    step.status = 'running';
    auditPlanStatusChange(plan, 'running', 'step_running');
    plan.status = 'running';
    // 2026-11-13：重新执行 ⇒ 清除"等待审批"子态（恢复后不得继续挂着暂停标记）
    if (plan.paused) plan.paused = false;

    const task = taskRegistry.getTask(step.taskId);
    if (task && task instanceof NoteTask) {
      task.setStatusDirect(TaskStatus.RUNNING);
    }

    this.savePlan(plan);

    // 发射步骤开始事件
    safePublish(OrchEvent.PLAN_STEP_START, {
      planId: plan.id,
      stepIndex: plan.steps.indexOf(step),
      stepName: step.description,
      description: step.description,
    });

    return step;
  }

  /**
   * 标记步骤为已完成，同步更新 TaskRegistry 中对应任务状态
   */
}
