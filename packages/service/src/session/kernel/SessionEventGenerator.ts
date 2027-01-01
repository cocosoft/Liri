/**
 * Phase B（XLA correctness spec）：模板引导的合法会话事件生成器（广度合成用例）。
 *
 * 只生成符合会话事件契约的序列（单调 seq / sessionId / 成对 tool_call+tool/result /
 * turn/start→turn/end / 可选 approval 挂起续跑 / compaction 摘要），不随机破坏不变量；
 * 用于影子扫描、差分预言机与自检回归的确定性种子输入。
 */
import type { LiriEvent } from '../types/events';
import { createHash } from 'node:crypto';
import { stableStringify } from './SessionCanonicalDigest';

export interface SessionEventGeneratorOptions {
  seed: number;
  sessionId?: string;
  turns?: number;
  includeApproval?: boolean;
  includeCompaction?: boolean;
  /** 合法边界模板：标题改名/工作区/工作模式/工具失败/中断取消 */
  includeTitleRename?: boolean;
  includeWorkspaceMeta?: boolean;
  includeToolFailure?: boolean;
  includeInterrupt?: boolean;
  startTime?: number;
}

export type SessionOperationKind =
  | 'title'
  | 'workspace'
  | 'work_mode'
  | 'section'
  | 'project_scope'
  | 'temporary'
  | 'approval'
  | 'compaction'
  | 'fork'
  | 'archive'
  | 'delete'
  | 'restore';

export interface SessionOperationTemplate {
  kind: SessionOperationKind;
  sessionId: string;
  targetSessionId?: string;
  /** 作用域/归档/临时等会话 metadata 模板字段 */
  metadata?: Record<string, unknown>;
}

/**
 * 合法会话/操作生成器：生成确定性操作序列模板，覆盖标题/工作区、审批、压缩、
 * fork 血缘、删除与回收站恢复；调用方可按模板组合事件或维护操作测试。
 */
export function generateLegalSessionOperations(options: {
  seed: number;
  sessionId?: string;
  includeAll?: boolean;
}): SessionOperationTemplate[] {
  const sessionId = options.sessionId ?? `sess-ops-${options.seed}`;
  const rng = mulberry32(options.seed);
  const ops: SessionOperationTemplate[] = [
    { kind: 'title', sessionId },
    { kind: 'workspace', sessionId },
    { kind: 'work_mode', sessionId },
    { kind: 'section', sessionId, metadata: { section: 'project' } },
    {
      kind: 'project_scope',
      sessionId,
      metadata: {
        moduleType: 'project',
        projectId: `proj_${options.seed}`,
        workspacePath: `workspace-${options.seed}`,
      },
    },
    { kind: 'temporary', sessionId, metadata: { temporary: true } },
  ];
  if (options.includeAll !== false || rng() > 0.3) {
    ops.push({ kind: 'approval', sessionId });
  }
  if (options.includeAll !== false || rng() > 0.4) {
    ops.push({ kind: 'compaction', sessionId });
  }
  const childId = `${sessionId}-fork-${options.seed}`;
  ops.push({ kind: 'fork', sessionId, targetSessionId: childId });
  ops.push({
    kind: 'archive',
    sessionId,
    metadata: { archivedAt: '2027-01-01T00:00:00Z' },
  });
  ops.push({ kind: 'delete', sessionId });
  ops.push({ kind: 'restore', sessionId });
  return ops;
}

export function verifyGeneratedSessionOperations(
  operations: readonly SessionOperationTemplate[]
): {
  ok: boolean;
  violations: Array<{ index: number; rule: string; detail: string }>;
} {
  const violations: Array<{ index: number; rule: string; detail: string }> = [];
  const deleted = new Set<string>();
  const createdFork = new Set<string>();
  operations.forEach((op, index) => {
    if (!op.sessionId) {
      violations.push({ index, rule: 'session-id-missing', detail: '' });
    }
    if (
      ['section', 'project_scope', 'temporary', 'archive'].includes(op.kind) &&
      (!op.metadata || Object.keys(op.metadata).length === 0)
    ) {
      violations.push({
        index,
        rule: 'operation-metadata-missing',
        detail: op.kind,
      });
    }
    if (
      op.kind === 'project_scope' &&
      typeof op.metadata?.projectId !== 'string'
    ) {
      violations.push({ index, rule: 'project-scope-missing', detail: '' });
    }
    if (op.kind === 'approval' || op.kind === 'compaction') {
      // 合法操作要求在这些阶段前后均已有关联会话（当前由 sessionId 承担）
    }
    if (op.kind === 'fork') {
      if (!op.targetSessionId) {
        violations.push({ index, rule: 'fork-target-missing', detail: '' });
      } else {
        createdFork.add(op.targetSessionId);
      }
    }
    if (op.kind === 'delete') deleted.add(op.sessionId);
    if (op.kind === 'restore') {
      if (!deleted.has(op.sessionId)) {
        violations.push({
          index,
          rule: 'restore-before-delete',
          detail: op.sessionId,
        });
      }
      deleted.delete(op.sessionId);
    }
    if (op.kind === 'fork' && deleted.has(op.sessionId)) {
      violations.push({
        index,
        rule: 'fork-deleted-source',
        detail: op.sessionId,
      });
    }
  });
  void createdFork;
  return { ok: violations.length === 0, violations };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateLegalSessionEvents(
  options: SessionEventGeneratorOptions
): LiriEvent[] {
  const rng = mulberry32(options.seed);
  const sessionId = options.sessionId ?? `sess-gen-${options.seed}`;
  const turns = Math.max(0, options.turns ?? 2);
  const events: LiriEvent[] = [];
  let seq = 0;
  let time = options.startTime ?? 1700000000000;
  const push = (type: string, data: Record<string, unknown>) => {
    seq += 1;
    time += 5;
    events.push({
      type,
      seq,
      time,
      sessionId,
      schemaVersion: 1,
      data,
    } as LiriEvent);
  };
  for (let turn = 1; turn <= turns; turn++) {
    push('turn/start', { turn, callSeq: seq + 1 });
    const userId = `msg-u-${turn}`;
    push('user/message', {
      content: `合成请求 #${turn} seed=${options.seed}`,
      messageId: userId,
    });
    const assistantId = `msg-a-${turn}`;
    const useTool = options.includeToolFailure === true || rng() > 0.25;
    const toolFails =
      options.includeToolFailure === true && turn === Math.max(1, turns);
    if (options.includeTitleRename && turn === 1) {
      push('session/title', {
        title: `合成会话标题 seed=${options.seed}`,
        source: 'manual',
      });
    }
    if (options.includeWorkspaceMeta && turn === 1) {
      push('session/workspace_changed', {
        workspacePath: `workspace-${options.seed}`,
      });
      push('session/work_mode_changed', { mode: 'plan' });
    }
    if (useTool) {
      const toolCallId = `call-${turn}-${Math.floor(rng() * 1e6)}`;
      push('assistant/thinking', {
        content: `思考 turn ${turn}`,
        messageId: assistantId,
      });
      push('assistant/tool_call', {
        name: 'bash',
        args: { command: `echo turn-${turn}` },
        toolCallId,
        messageId: assistantId,
        callSeq: seq + 1,
      });
      if (options.includeApproval && turn % 2 === 0) {
        const inboxId = `inbox-${turn}`;
        push('tool/result', {
          callSeq: seq,
          toolCallId,
          toolName: 'bash',
          result: JSON.stringify({ status: 'awaiting_approval', inboxId }),
          isError: false,
          messageId: assistantId,
        });
        push('session/suspension', {
          phase: 'suspended',
          turn,
          terminationReason: 'awaiting_approval',
          toolCallId,
          inboxId,
          callSeq: seq + 1,
        });
        push('session/suspension', {
          phase: 'resumed',
          turn,
          inboxId,
          toolCallId,
          callSeq: seq + 1,
        });
        push('tool/result', {
          callSeq: seq,
          toolCallId,
          toolName: 'bash',
          result: `[OK]\nturn-${turn}\n`,
          isError: false,
          messageId: assistantId,
        });
      } else {
        push('tool/result', {
          callSeq: seq,
          toolCallId,
          toolName: 'bash',
          result: toolFails
            ? `[FAILED:tool_error] synthetic failure turn-${turn}`
            : `[OK]\nturn-${turn}\n`,
          isError: toolFails,
          ...(toolFails ? { failureKind: 'tool_error' } : {}),
          messageId: assistantId,
        });
      }
    }
    push('assistant/text', {
      content: `完成 turn ${turn}（seed=${options.seed}）`,
      messageId: assistantId,
    });
    if (options.includeCompaction && turn === turns) {
      const startSeq = Math.max(1, 1);
      push('context/compaction', {
        phase: 'done',
        compactedRange: { startSeq, endSeq: seq },
        summary: `压缩摘要 seed=${options.seed} turns=${turns}`,
        beforeTokens: 1000,
        afterTokens: 500,
        savingPercent: 50,
      });
    }
    const interrupted =
      options.includeInterrupt === true && turn === Math.max(1, turns);
    push('turn/end', {
      turn,
      finishReason: interrupted ? 'canceled' : 'stop',
      terminationReason: interrupted ? 'system_aborted' : 'completed',
      callSeq: seq + 1,
    });
  }
  return events;
}

export interface HermeticSessionFixture {
  schemaVersion: 1;
  generatedBy: 'SessionEventGenerator';
  sessionId: string;
  eventCount: number;
  digest: string;
  events: LiriEvent[];
}

/**
 * 将生成器事件包装为可直接落盘的 hermetic fixture（带 digest，可复现/校验）。
 * 纯函数；调用方负责写入受管 temp 或测试夹具目录。
 */
export function createHermeticSessionFixture(
  events: readonly LiriEvent[]
): HermeticSessionFixture {
  const sessionId = events[0]?.sessionId ?? '';
  const digest = createHash('sha256')
    .update(stableStringify(events))
    .digest('hex');
  return {
    schemaVersion: 1,
    generatedBy: 'SessionEventGenerator',
    sessionId,
    eventCount: events.length,
    digest,
    events: [...events],
  };
}

export interface GeneratedSessionViolation {
  seq: number;
  rule: string;
  detail: string;
}

/** 校验合成事件序列满足最小会话契约（供生成器自检/差分测试复用）。 */
export function verifyGeneratedSessionEvents(events: readonly LiriEvent[]): {
  ok: boolean;
  violations: GeneratedSessionViolation[];
} {
  const violations: GeneratedSessionViolation[] = [];
  let lastSeq = 0;
  let sessionId: string | undefined;
  let openTurn: number | null = null;
  const declared = new Set<string>();
  const answered = new Set<string>();
  const requireString = (
    data: Record<string, unknown> | undefined,
    fields: string[]
  ): void => {
    for (const field of fields) {
      if (typeof data?.[field] !== 'string' || !String(data[field]).trim()) {
        violations.push({
          seq: currentSeq,
          rule: 'payload-field-missing',
          detail: field,
        });
      }
    }
  };
  let currentSeq = 0;
  for (const ev of events) {
    currentSeq = ev.seq;
    if (ev.seq !== lastSeq + 1) {
      violations.push({
        seq: ev.seq,
        rule: 'seq-not-contiguous',
        detail: `seq ${ev.seq} follows ${lastSeq}`,
      });
    }
    lastSeq = ev.seq;
    if (ev.schemaVersion !== 1) {
      violations.push({
        seq: ev.seq,
        rule: 'schema-version-invalid',
        detail: String(ev.schemaVersion),
      });
    }
    if (!sessionId) sessionId = ev.sessionId;
    else if (ev.sessionId !== sessionId) {
      violations.push({
        seq: ev.seq,
        rule: 'session-id-mismatch',
        detail: `${ev.sessionId} != ${sessionId}`,
      });
    }
    const data = (ev.data ?? {}) as Record<string, unknown>;
    if (ev.type === 'turn/start') {
      if (openTurn !== null) {
        violations.push({
          seq: ev.seq,
          rule: 'turn-already-open',
          detail: `turn ${openTurn}`,
        });
      }
      if (typeof data.turn !== 'number') {
        violations.push({
          seq: ev.seq,
          rule: 'payload-field-missing',
          detail: 'turn',
        });
      }
      openTurn = Number(data.turn ?? 0);
    } else if (ev.type === 'turn/end') {
      if (openTurn === null) {
        violations.push({
          seq: ev.seq,
          rule: 'turn-end-without-start',
          detail: 'no open turn',
        });
      }
      requireString(data, ['finishReason']);
      openTurn = null;
    } else if (ev.type === 'user/message') {
      requireString(data, ['messageId']);
    } else if (
      ev.type === 'assistant/text' ||
      ev.type === 'assistant/thinking'
    ) {
      requireString(data, ['content', 'messageId']);
    } else if (ev.type === 'assistant/tool_call') {
      const id = data.toolCallId;
      requireString(data, ['name', 'toolCallId']);
      if (typeof id !== 'string' || !id) {
        violations.push({
          seq: ev.seq,
          rule: 'tool-call-id-missing',
          detail: '',
        });
      } else {
        if (declared.has(id)) {
          violations.push({
            seq: ev.seq,
            rule: 'duplicate-tool-call',
            detail: id,
          });
        }
        declared.add(id);
      }
    } else if (ev.type === 'tool/result') {
      const id = data.toolCallId;
      requireString(data, ['toolCallId', 'toolName']);
      if (typeof data.isError !== 'boolean') {
        violations.push({
          seq: ev.seq,
          rule: 'payload-field-missing',
          detail: 'isError',
        });
      }
      if (typeof id !== 'string' || !declared.has(id)) {
        violations.push({
          seq: ev.seq,
          rule: 'tool-result-without-declaration',
          detail: String(id ?? ''),
        });
      } else {
        answered.add(id);
      }
    } else if (ev.type === 'session/title') {
      requireString(data, ['title']);
    } else if (ev.type === 'session/work_mode_changed') {
      requireString(data, ['mode']);
    } else if (ev.type === 'session/workspace_changed') {
      requireString(data, ['workspacePath']);
    } else if (ev.type === 'context/compaction') {
      requireString(data, ['phase', 'summary']);
    } else if (ev.type === 'session/suspension') {
      requireString(data, ['phase']);
    }
  }
  if (openTurn !== null) {
    violations.push({
      seq: lastSeq,
      rule: 'turn-not-closed',
      detail: `turn ${openTurn}`,
    });
  }
  return { ok: violations.length === 0, violations };
}
