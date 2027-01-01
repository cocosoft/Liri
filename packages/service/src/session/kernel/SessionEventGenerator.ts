/**
 * Phase B（XLA correctness spec）：模板引导的合法会话事件生成器（广度合成用例）。
 *
 * 只生成符合会话事件契约的序列（单调 seq / sessionId / 成对 tool_call+tool/result /
 * turn/start→turn/end / 可选 approval 挂起续跑 / compaction 摘要），不随机破坏不变量；
 * 用于影子扫描、差分预言机与自检回归的确定性种子输入。
 */
import type { LiriEvent } from '../types/events';

export interface SessionEventGeneratorOptions {
  seed: number;
  sessionId?: string;
  turns?: number;
  includeApproval?: boolean;
  includeCompaction?: boolean;
  startTime?: number;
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
  const turns = Math.max(1, options.turns ?? 2);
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
    const useTool = rng() > 0.25;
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
          result: `[OK]\nturn-${turn}\n`,
          isError: false,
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
    push('turn/end', {
      turn,
      finishReason: 'stop',
      terminationReason: 'completed',
      callSeq: seq + 1,
    });
  }
  return events;
}

export interface GeneratedSessionViolation {
  seq: number;
  rule: string;
  detail: string;
}

/** 校验合成事件序列满足最小会话契约（供生成器自检/差分测试复用）。 */
export function verifyGeneratedSessionEvents(
  events: readonly LiriEvent[]
): { ok: boolean; violations: GeneratedSessionViolation[] } {
  const violations: GeneratedSessionViolation[] = [];
  let lastSeq = 0;
  let openTurn: number | null = null;
  const declared = new Set<string>();
  const answered = new Set<string>();
  for (const ev of events) {
    if (ev.seq <= lastSeq) {
      violations.push({ seq: ev.seq, rule: 'monotonic-seq', detail: `seq ${ev.seq} <= ${lastSeq}` });
    }
    lastSeq = ev.seq;
    if (ev.type === 'turn/start') {
      if (openTurn !== null) {
        violations.push({ seq: ev.seq, rule: 'turn-already-open', detail: `turn ${openTurn}` });
      }
      openTurn = Number((ev.data as { turn?: unknown })?.turn ?? 0);
    } else if (ev.type === 'turn/end') {
      if (openTurn === null) {
        violations.push({ seq: ev.seq, rule: 'turn-end-without-start', detail: 'no open turn' });
      }
      openTurn = null;
    } else if (ev.type === 'assistant/tool_call') {
      const id = (ev.data as { toolCallId?: unknown })?.toolCallId;
      if (typeof id !== 'string' || !id) {
        violations.push({ seq: ev.seq, rule: 'tool-call-id-missing', detail: '' });
      } else {
        if (declared.has(id)) {
          violations.push({ seq: ev.seq, rule: 'duplicate-tool-call', detail: id });
        }
        declared.add(id);
      }
    } else if (ev.type === 'tool/result') {
      const id = (ev.data as { toolCallId?: unknown })?.toolCallId;
      if (typeof id !== 'string' || !declared.has(id)) {
        violations.push({ seq: ev.seq, rule: 'tool-result-without-declaration', detail: String(id ?? '') });
      } else {
        answered.add(id);
      }
    }
  }
  if (openTurn !== null) {
    violations.push({ seq: lastSeq, rule: 'turn-not-closed', detail: `turn ${openTurn}` });
  }
  return { ok: violations.length === 0, violations };
}
