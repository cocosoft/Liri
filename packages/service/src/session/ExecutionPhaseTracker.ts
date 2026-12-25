/**
 * 执行阶段追踪器
 *
 * 轻量阶段记录器，与 SessionStateMachine 的 RUNNING 状态共存。
 * 职责：记录当前执行阶段、进度、产出物，通过回调函数向前端推送状态变更。
 *
 * 设计原则：
 * 1. 不是状态机，不控制流程流转——仅做记录和通知
 * 2. 由 TAORLoop / OrchEngine 在任务编排过程中驱动阶段切换
 * 3. 不持有阻塞/等待逻辑
 * 4. Plan/Do 模式由调用方决策，ExecutionPhaseTracker 仅记录切换事件中的 mode 字段
 *    - Plan 模式下：阶段在 analyzing/designing 间切换（不写文件）
 *    - Do 模式下：阶段在 implementing/verifying 间切换（写文件变更）
 */

// ─── 类型定义 ────────────────────────────────────────────────────────────────

/** 执行阶段 */
export type ExecutionPhase =
  | 'analyzing'
  | 'designing'
  | 'implementing'
  | 'verifying'
  | 'presenting';

/**
 * 工作模式
 * `null` 表示尚无驱动方设置（默认值，不再塞假的 'plan' 占位）。
 * 真实模式由会话 metadata.workMode 承载并由前端徽标展示，
 * 本字段仅记录工作模式切换事件，无驱动方时保持 null（诚实的未设置态）。
 */
export type WorkMode = 'plan' | 'do' | null;

/** 产出物 */
export interface Artifact {
  type: 'analysis' | 'design' | 'code' | 'diff' | 'report';
  summary: string;
  detail?: string;
  files?: string[];
  /** 阶段 3（2026-12-25）：该产出物对文件的净变更类型（缺省 modified） */
  change?: 'added' | 'modified' | 'deleted';
  /** 文件超过变更摘要上限（不读取正文/不算文本 diff，不阻塞交付） */
  oversized?: boolean;
  /** 文件变更前字节数（首轮快照；新建文件缺省） */
  beforeBytes?: number;
  /** 文件变更后字节数 */
  afterBytes?: number;
  /** 附加说明（如 oversized 原因 / 差异摘要） */
  note?: string;
}

/** 阶段记录 */
export interface PhaseRecord {
  phase: ExecutionPhase;
  enteredAt: number;
  description: string;
  progress: number; // 0-100
  artifacts: Artifact[];
}

/** 阶段事件（用于前端推送） */
export interface PhaseEvent {
  sessionId: string;
  mode: WorkMode;
  phase: ExecutionPhase;
  progress: number;
  description: string;
  timestamp: number;
  steps?: {
    name: string;
    status: 'pending' | 'in_progress' | 'done' | 'failed';
  }[];
  currentStep?: string;
}

/** 进度数据（映射到前端 ProgressData） */
export interface ProgressData {
  steps: {
    name: string;
    status: 'pending' | 'in_progress' | 'done' | 'failed';
  }[];
  currentStep: string;
}

/** 交付物数据（映射到前端 DeliverableData） */
export interface DeliverableData {
  files: {
    path: string;
    change: 'added' | 'modified' | 'deleted';
    status: 'pending' | 'verified' | 'failed';
    /** 阶段 3：超过变更摘要上限（仅登记元数据，不读取正文/不算 diff） */
    oversized?: boolean;
    beforeBytes?: number;
    afterBytes?: number;
    note?: string;
  }[];
  summary: string;
}

/** 每轮交付物文件上限（设计 §4.2.4：≤8 条，超出截断并在摘要注明） */
export const DELIVERABLE_MAX_FILES = 8;

/** 更新回调签名 */
export type PhaseUpdateCallback = (event: PhaseEvent) => void;

// ─── 追踪器实现 ──────────────────────────────────────────────────────────────

export class ExecutionPhaseTracker {
  private sessionId: string;
  private mode: WorkMode = null;
  private currentPhase: ExecutionPhase | null = null;
  private history: PhaseRecord[] = [];
  private currentSteps: ProgressData['steps'] = [];
  private currentStep: string = '';
  private onUpdate: PhaseUpdateCallback;

  constructor(sessionId: string, onUpdate: PhaseUpdateCallback) {
    this.sessionId = sessionId;
    this.onUpdate = onUpdate;
  }

  /** 设置工作模式（Plan/Do） */
  setMode(mode: Exclude<WorkMode, null>): void {
    this.mode = mode;
  }

  /** 获取当前工作模式 */
  getMode(): WorkMode {
    return this.mode;
  }

  /** 进入新阶段 */
  enter(phase: ExecutionPhase, description: string): void {
    this.currentPhase = phase;

    const record: PhaseRecord = {
      phase,
      enteredAt: Date.now(),
      description,
      progress: 0,
      artifacts: [],
    };

    this.history.push(record);
    this.emitUpdate();
  }

  /** 更新当前阶段进度 */
  updateProgress(percent: number, detail: string): void {
    if (!this.currentPhase) return;

    const currentRecord = this.history[this.history.length - 1];
    if (currentRecord) {
      currentRecord.progress = Math.max(0, Math.min(100, percent));
      if (detail) {
        currentRecord.description = detail;
      }
    }

    this.emitUpdate();
  }

  /** 更新步骤列表 */
  updateSteps(steps: ProgressData['steps'], currentStep: string): void {
    this.currentSteps = steps;
    this.currentStep = currentStep;
    this.emitUpdate();
  }

  /** 记录产出物 */
  addArtifact(artifact: Artifact): void {
    if (!this.currentPhase) return;

    const currentRecord = this.history[this.history.length - 1];
    if (currentRecord) {
      currentRecord.artifacts.push(artifact);
    }

    this.emitUpdate();
  }

  /** 获取完整历史 */
  getHistory(): PhaseRecord[] {
    return [...this.history];
  }

  /** 获取当前阶段 */
  getCurrentPhase(): ExecutionPhase | null {
    return this.currentPhase;
  }

  /** 获取当前进度 */
  getCurrentProgress(): number {
    if (this.history.length === 0) return 0;
    return this.history[this.history.length - 1].progress;
  }

  /**
   * 构建交付物数据（从当前阶段的产出物）
   *
   * 阶段 3（2026-12-25）：同一文件在一轮内多次编辑只计一条净变化
   * （保留首次 change/beforeBytes，合并最新 afterBytes/oversized/note）；
   * 文件数上限 `DELIVERABLE_MAX_FILES`（≤8），超出截断并在摘要如实注明。
   */
  buildDeliverableData(): DeliverableData | null {
    const currentRecord = this.history[this.history.length - 1];
    if (!currentRecord || currentRecord.artifacts.length === 0) return null;

    const fileMap = new Map<string, DeliverableData['files'][number]>();
    const summaryParts: string[] = [];

    for (const artifact of currentRecord.artifacts) {
      if (artifact.files) {
        for (const filePath of artifact.files) {
          const existing = fileMap.get(filePath);
          if (!existing) {
            fileMap.set(filePath, {
              path: filePath,
              change: artifact.change ?? 'modified',
              status: 'pending',
              ...(artifact.oversized ? { oversized: true } : {}),
              ...(typeof artifact.beforeBytes === 'number'
                ? { beforeBytes: artifact.beforeBytes }
                : {}),
              ...(typeof artifact.afterBytes === 'number'
                ? { afterBytes: artifact.afterBytes }
                : {}),
              ...(artifact.note ? { note: artifact.note } : {}),
            });
          } else {
            // 净变化合并：change/beforeBytes 取首次触碰，afterBytes/oversized/note 取最新
            if (artifact.oversized) existing.oversized = true;
            if (typeof artifact.afterBytes === 'number') {
              existing.afterBytes = artifact.afterBytes;
            }
            if (artifact.note) existing.note = artifact.note;
          }
        }
      }
      if (artifact.summary && !summaryParts.includes(artifact.summary)) {
        summaryParts.push(artifact.summary);
      }
    }

    const allFiles = [...fileMap.values()];
    const files = allFiles.slice(0, DELIVERABLE_MAX_FILES);
    let summary = summaryParts.join('; ');
    if (allFiles.length > DELIVERABLE_MAX_FILES) {
      summary += `（另有 ${allFiles.length - DELIVERABLE_MAX_FILES} 个文件未列出）`;
    }

    return {
      files,
      summary,
    };
  }

  /** 构建进度数据 */
  buildProgressData(): ProgressData {
    return {
      steps: this.currentSteps,
      currentStep: this.currentStep,
    };
  }

  /** 重置（退出执行态时） */
  reset(): void {
    this.currentPhase = null;
    this.history = [];
    this.currentSteps = [];
    this.currentStep = '';
  }

  /** 序列化用于前端推送 */
  toPhaseEvent(): PhaseEvent {
    const currentRecord =
      this.history.length > 0 ? this.history[this.history.length - 1] : null;

    return {
      sessionId: this.sessionId,
      mode: this.mode,
      phase: this.currentPhase || 'analyzing',
      progress: currentRecord?.progress || 0,
      description: currentRecord?.description || '',
      timestamp: Date.now(),
      steps: this.currentSteps.length > 0 ? this.currentSteps : undefined,
      currentStep: this.currentStep || undefined,
    };
  }

  /** 触发回调通知 */
  private emitUpdate(): void {
    this.onUpdate(this.toPhaseEvent());
  }
}
