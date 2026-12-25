/**
 * PR链接信息
 */
export interface PrLink {
  number: number;
  url: string;
  repository: string;
}

/**
 * 会话元数据接口
 */
export interface SessionMetadata {
  title: string;
  tags: string[];
  mode: string;
  /** plan/do 工作模式（见 `.trae/specs/plan-do-mode.md`；事实来源为后端会话 metadata） */
  workMode?: 'plan' | 'do';
  /**
   * B1（2026-11-09）：会话自主度（demand = 用户只给目标，自动规划/执行/验收/交付）。
   * 缺省 `undefined` === `interactive`（既有行为不变）；取值校验见 `chat/autonomy.ts`。
   */
  autonomy?: 'interactive' | 'demand';
  model?: string;
  workspaceId?: string;
  providerId?: string;
  tasksOverride?: unknown;
  worktreeState?: any;
  prLink?: PrLink;
  /** M1-T1.3（2026-08-31）：列表置顶标记——更新时不得 touch updatedAt（防列表重排） */
  pinned?: boolean;
  /** 2026-12-25：会话级已读游标 / 归档时间 */
  lastReadSeq?: number;
  lastReadAt?: number;
  archivedAt?: string | null;
  /** 2026-12-25：会话分区标签（用户自定义分组，不 touch updatedAt） */
  section?: string;
  /** 2026-12-25：元数据乐观并发版本（每次更新自增） */
  metadataRevision?: number;
  /** P4b（2026-10-16）：会话级工具 profile 能力标签（`media` / `coding` 等）——
   * 经 `resolveToolProfileCategories()` 并入工具可见性类别；与 `types/session.ts` 同名副本保持一致 */
  toolProfile?: string[];
  /** PR-3（2026-10-23）：会话级审批模式（`auto-local` = 只读 + 工作区内本地写自动执行） */
  approvalMode?: 'ask' | 'auto-local';
  /** 2026-12-19（P0 默认安全）：会话级沙箱权限位（三档 preset 写入；缺省 ⇒ 跟随全局 `sandbox.permissionLevel`） */
  sandboxPermissionLevel?: 'readonly' | 'standard' | 'full';
  /** M4-T4.1（2026-08-31）：会话来源渠道（set_once，通道会话首次请求时补写）——
   * 供 CoreAPIImpl._resolveSessionSource 读取；非通道会话为 undefined */
  channel?: string;
  tokenUsage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    costStatus: 'unknown' | 'estimated' | 'actual';
    lastPromptTokens: number;
  };
  sessionSource?: {
    userId: string;
    source: string;
    chatType: string;
    routingId: string;
  };
}

/**
 * 会话元数据类
 */
export class SessionMetadata implements SessionMetadata {
  /**
   * 创建一个新的会话元数据实例
   * @param title 会话标题
   * @param tags 会话标签
   * @param mode 会话模式
   * @param worktreeState 工作树状态
   * @param prLink PR链接信息
   */
  constructor(
    public title: string,
    public tags: string[] = [],
    public mode: string = 'default',
    public worktreeState?: any,
    public prLink?: PrLink,
    public tokenUsage?: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      reasoningTokens: number;
      totalTokens: number;
      estimatedCostUsd: number;
      costStatus: 'unknown' | 'estimated' | 'actual';
      lastPromptTokens: number;
    },
    public sessionSource?: {
      userId: string;
      source: string;
      chatType: string;
      routingId: string;
    },
    public pinned?: boolean
  ) {}

  /** plan/do 工作模式（见 `.trae/specs/plan-do-mode.md`） */
  workMode?: 'plan' | 'do';

  /** B1（2026-11-09）：会话自主度（缺省 === interactive；见 `chat/autonomy.ts`） */
  autonomy?: 'interactive' | 'demand';

  /**
   * B7（2026-11-09，设计稿 §5-4）：demand 会话的歧义问询预算是否已用尽。
   * 结构化标记（非字符串）⇒ 跨重启保持「最多问 1 次」；非 demand 会话恒不置位。
   */
  demandAskUsed?: boolean;

  /** P4b（2026-10-16）：会话级工具 profile 能力标签（见 `@modules/tools` 的 `TOOL_PROFILE_CATEGORIES`） */
  toolProfile?: string[];
  /** 2026-12-25：会话分区标签（用户自定义分组） */
  section?: string;
  /** 2026-12-25：元数据乐观并发版本 */
  metadataRevision?: number;
  /** PR-3（2026-10-23）：会话级审批模式（`auto-local` = 只读 + 工作区内本地写自动执行） */
  approvalMode?: 'ask' | 'auto-local';
  /** 2026-12-19（P0 默认安全）：会话级沙箱权限位（三档 preset 写入；缺省 ⇒ 跟随全局配置） */
  sandboxPermissionLevel?: 'readonly' | 'standard' | 'full';

  addTag(tag: string): void {
    if (!this.tags.includes(tag)) {
      this.tags.push(tag);
    }
  }

  removeTag(tag: string): void {
    this.tags = this.tags.filter((t) => t !== tag);
  }

  setPrLink(prLink: PrLink): void {
    this.prLink = prLink;
  }

  clearPrLink(): void {
    this.prLink = undefined;
  }

  toJSON(): object {
    return {
      title: this.title,
      tags: this.tags,
      mode: this.mode,
      worktreeState: this.worktreeState,
      prLink: this.prLink,
      ...(this.workMode !== undefined ? { workMode: this.workMode } : {}),
      ...(this.autonomy !== undefined ? { autonomy: this.autonomy } : {}),
      ...(this.demandAskUsed === true ? { demandAskUsed: true } : {}),
      ...(this.toolProfile !== undefined
        ? { toolProfile: this.toolProfile }
        : {}),
      ...(this.pinned !== undefined ? { pinned: this.pinned } : {}),
      ...(this.section ? { section: this.section } : {}),
      ...(this.metadataRevision !== undefined
        ? { metadataRevision: this.metadataRevision }
        : {}),
      ...(this.tokenUsage ? { tokenUsage: this.tokenUsage } : {}),
      ...(this.sessionSource ? { sessionSource: this.sessionSource } : {}),
    };
  }

  static fromJSON(data: any): SessionMetadata {
    const meta = new SessionMetadata(
      data.title,
      data.tags || [],
      data.mode || 'default',
      data.worktreeState,
      data.prLink,
      data.tokenUsage,
      data.sessionSource,
      data.pinned === true ? true : undefined
    );
    // plan/do 工作模式：仅在合法取值时保留（非法/缺省视为未设置）
    if (data.workMode === 'plan' || data.workMode === 'do') {
      meta.workMode = data.workMode;
    }
    // B1（2026-11-09）：会话自主度——仅在合法取值时保留（缺省/非法视为未设置）
    if (data.autonomy === 'interactive' || data.autonomy === 'demand') {
      meta.autonomy = data.autonomy;
    }
    // B7（2026-11-09）：问询预算标记——仅接受 true（缺省/脏值视为未用）
    if (data.demandAskUsed === true) meta.demandAskUsed = true;
    // P4b（2026-10-16）：工具 profile 标签——仅接受字符串数组（非法形态视为未设置，不造默认值）
    if (Array.isArray(data.toolProfile)) {
      meta.toolProfile = data.toolProfile.filter(
        (t: unknown): t is string => typeof t === 'string'
      );
    }
    if (typeof data.section === 'string' && data.section.trim().length > 0) {
      meta.section = data.section.trim().slice(0, 40);
    }
    if (
      typeof data.metadataRevision === 'number' &&
      Number.isInteger(data.metadataRevision) &&
      data.metadataRevision >= 0
    ) {
      meta.metadataRevision = data.metadataRevision;
    }
    return meta;
  }
}
