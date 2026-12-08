// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 终稿校验（从 `ReActToolLoop` 外移，守 R04-001 行数）：
 *
 * 1. P1-1②（2026-09-28）：mermaid 结构预检 —— 不合格 ⇒ 回喂修正指令一次；
 * 2. R5（2026-12-08）：结论-证据绑定 —— 长终稿且已取证但无任何可追溯依据 ⇒ 回喂一次。
 *
 * 只做判定与指令生成；副作用（落事件、注入 steering、标记已回喂）由调用方注入，
 * 便于 `ReActToolLoop` 维持原有事务顺序（先落盘、再注入）。
 */

import { renderGoalTemplate } from '@openliri/infra/constants/goalTemplates';
import {
  formatMermaidIssues,
  lintMermaidBlocks,
  type MermaidLintIssue,
} from '@openliri/infra/utils/mermaidLint';
import type { LiriEvent } from '@modules/session/types/events';

import {
  buildEvidenceBindingInstruction,
  needsEvidenceBinding,
} from './evidenceBinding';

export type FinalOutputValidationKind = 'mermaid' | 'evidence';

export interface FinalOutputValidationInput {
  text: string;
  /** 本轮是否仍带工具调用（外部拦停时不是终稿，不校验） */
  toolCallCount: number;
  completedToolCalls: number;
  outputValidationRetried: boolean;
  evidenceBindingRetried: boolean;
}

export interface FinalOutputValidationActions {
  markOutputValidationRetried(): void;
  markEvidenceBindingRetried(): void;
  emitValidationInjected(
    kind: FinalOutputValidationKind,
    issues: MermaidLintIssue[],
    text: string
  ): Promise<void>;
  pushSteering(text: string): void;
  supersedeNextRoundText(): void;
}

export interface FinalOutputValidationOutcome {
  retried: boolean;
  kind?: FinalOutputValidationKind;
  issues?: MermaidLintIssue[];
  issueCount?: number;
}

/** 终稿校验主入口（顺序：先"交付得对不对"，再"结论是否可追溯"）。 */
export async function validateFinalOutput(
  input: FinalOutputValidationInput,
  actions: FinalOutputValidationActions
): Promise<FinalOutputValidationOutcome> {
  if (input.toolCallCount > 0) return { retried: false };
  const text = (input.text ?? '').trim();
  if (!text) return { retried: false };

  if (!input.outputValidationRetried) {
    const issues = lintMermaidBlocks(text);
    if (issues.length > 0) {
      const instruction = renderGoalTemplate('mermaid_repair', {
        issues: formatMermaidIssues(issues),
      });
      await actions.emitValidationInjected('mermaid', issues, instruction);
      actions.markOutputValidationRetried();
      actions.supersedeNextRoundText();
      actions.pushSteering(instruction);
      return {
        retried: true,
        kind: 'mermaid',
        issues,
        issueCount: issues.length,
      };
    }
  }

  if (
    !input.evidenceBindingRetried &&
    needsEvidenceBinding({
      text,
      completedToolCalls: input.completedToolCalls,
    })
  ) {
    const instruction = buildEvidenceBindingInstruction();
    await actions.emitValidationInjected('evidence', [], instruction);
    actions.markEvidenceBindingRetried();
    actions.supersedeNextRoundText();
    actions.pushSteering(instruction);
    return { retried: true, kind: 'evidence' };
  }

  return { retried: false };
}

/** 落一条 `validation/injected` 事件（模型可见输入必须可从事件日志重建）。 */
export async function emitValidationInjectedEvent(input: {
  sessionId: string;
  appendStreamEvent?:
    | ((
        sessionId: string,
        event: LiriEvent<'validation/injected'>
      ) => Promise<unknown>)
    | undefined;
  kind: FinalOutputValidationKind;
  issues: MermaidLintIssue[];
  text: string;
}): Promise<void> {
  const { appendStreamEvent } = input;
  // 观测面能力缺失（如单测替身未装配）⇒ 如实不落（不伪造）
  if (!appendStreamEvent) return;
  const event: LiriEvent<'validation/injected'> = {
    type: 'validation/injected',
    schemaVersion: 1,
    seq: 0,
    time: Date.now(),
    sessionId: input.sessionId,
    data: {
      kind: input.kind,
      issues: input.issues,
      channel: 'steering',
      text: input.text,
    },
  };
  try {
    await appendStreamEvent(input.sessionId, event);
  } catch {
    // @ignore-catch — 事件落盘属观测面，失败不得中断自纠回路（CS03）
  }
}
