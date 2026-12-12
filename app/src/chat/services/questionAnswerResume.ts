// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * questionAnswerResume —— 「答复触发续跑」的一次性答案注入表（L4，2026-12-12）
 *
 * **为什么需要**：提问的等待此前是**进程内 promise**（`pendingInteractions`）。一旦进程内
 * 等待者已不在（服务重启 / 等待超时 fail-closed / 流已收尾），答复只剩"落盘"这一半 ——
 * 任务不会继续（与审批卡"答复 ⇒ 续跑"不同源）。
 *
 * **做法**：答复侧登记 `(sessionId, toolCallId, answers)` ⇒ 续跑侧取走并把它转成循环的
 * `interactionContext`（重放的调用据此**注入**用户答案，而不是再问一遍）。
 *
 * **边界（如实）**：
 * - 仅**进程内**一次性传递（不落盘）；跨进程重启后的答案走事件日志（`user/message.questionId`），
 *   由续跑侧重放调用即可（届时会重新提问，而不是静默丢答案）。
 * - 单会话至多 1 条（新覆盖旧）：同一会话不可能同时有两条待注入的答复。
 */
export interface QuestionAnswerInjection {
  sessionId: string;
  /** 待注入的工具调用 id（续跑重放集合里必须能找到它，否则本次注入作废） */
  toolCallId: string;
  answers: string[];
  createdAt: number;
}

export class QuestionAnswerResumeRegistry {
  /** key = sessionId（单槽：新答复覆盖旧答复） */
  private readonly entries = new Map<string, QuestionAnswerInjection>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** 登记一条待注入答复（覆盖同会话旧条目） */
  register(sessionId: string, toolCallId: string, answers: string[]): void {
    if (!sessionId || !toolCallId || answers.length === 0) return;
    this.entries.set(sessionId, {
      sessionId,
      toolCallId,
      answers: [...answers],
      createdAt: this.now(),
    });
  }

  /** **原子取走**（并发/重复续跑只允许一次命中） */
  take(sessionId: string): QuestionAnswerInjection | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    this.entries.delete(sessionId);
    return entry;
  }

  /** 只读探测（诊断/单测） */
  peek(sessionId: string): QuestionAnswerInjection | undefined {
    return this.entries.get(sessionId);
  }

  /** 主动清理（续跑未能消费 / 会话拆除） */
  clear(sessionId: string): boolean {
    return this.entries.delete(sessionId);
  }

  /** 当前条目数（测试/诊断） */
  size(): number {
    return this.entries.size;
  }

  /** 清理全部（仅测试/进程收尾） */
  clearAll(): void {
    this.entries.clear();
  }
}

let singleton: QuestionAnswerResumeRegistry | undefined;

/** 唯一实例（生产用；测试请自行 `new QuestionAnswerResumeRegistry(fakeNow)`） */
export function getQuestionAnswerResumeRegistry(): QuestionAnswerResumeRegistry {
  if (!singleton) singleton = new QuestionAnswerResumeRegistry();
  return singleton;
}
