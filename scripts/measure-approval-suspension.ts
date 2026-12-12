/**
 * S2-b-1 观察项读数（审批「调用级挂起」，开关 `APPROVAL_CALL_SUSPEND`）。
 *
 * 数据源：`$LIRI_DATA_DIR/sessions/**\/events.jsonl`（排除 `.trash`）——**只读**、零副作用。
 *
 * 口径（CS02：一律取持久化枚举，不做文案匹配）：
 *  - 审批回合（**双口径**）：L5 前 = `turn/end.data.terminationReason === 'awaiting_approval'`；
 *    L5（2026-12-12，`INV-EC-C3`）后挂起轮**不写 `turn/end`**，归属键改由
 *    `session/suspension.data.phase === 'suspended'` 承担 ⇒ 两条口径按 turn 去重合并，
 *    跨版本数据用同一把尺子（否则 L5 之后的 awaiting 恒为 0、判据①无从取样）。
 *  - 挂起点字段 = `turn/end.data.suspendedAtCallSeq`（3b 起；与开关无关）或
 *    `session/suspension.data.suspendedAtCallSeq`（L5 后挂起轮只落这一处），按 turn 去重
 *  - 快照生命周期 = `session/suspension.data.phase ∈ {saved,hit,miss}`；hit 比例 = hit / (hit + miss)
 *  - 审批密集会话 = 该会话 `awaiting` 回合数 ≥ `--dense`（默认 3）
 *
 * **命中上界估算**（`estimate`，只读历史事件，不冒充真实命中）：
 *   口径 B 的严格等式要求「快照 == 现状重建」。以下三种情况**必然不等**（单测已钉住）：
 *   ② 同轮已有工具落定（落盘内容块 JSON vs 快照纯文本）；
 *   ③ 同轮有成功的 file_write / file_edit（快照多一条交付提示 system 消息）；
 *   ④ 更早回合用过工具（流式构建跨轮裁剪 vs 续跑不裁剪）。
 *   三者都不成立的 awaiting 回合 = **上界**（assistant 正文/参数序列化等无法离线判定，不计入）。
 *
 * 观察判据（`.trae/specs/default-off-switches-review-gates.md` #22）：
 *  ① 开关开启的审批密集会话：hit 比例 ≥ 90%（真实开关开启后读 `session/suspension`）
 *  ② 无「工具被重复执行 / 批准后上下文错位」反馈（人工核对，本脚本不判）
 *  ③ 开/关对照的 `inputTokens`（本脚本**不**统计：事件层无 usage 字段，不得臆造；见台账备注）
 *
 * 用法：
 *   bun run scripts/measure-approval-suspension.ts [--since 2026-11-30] [--dense 3] [--json]
 *   `--since` 为 ISO 日期（UTC 边界），用于"开关开观察期"窗口。
 */
import { createReadStream, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const sinceIdx = args.indexOf('--since');
const sinceArg = sinceIdx >= 0 ? args[sinceIdx + 1] : undefined;
const denseIdx = args.indexOf('--dense');
const denseArg = denseIdx >= 0 ? args[denseIdx + 1] : undefined;
const asJson = args.includes('--json');
const SINCE_MS = sinceArg ? Date.parse(`${sinceArg}T00:00:00Z`) : 0;
if (sinceArg && Number.isNaN(SINCE_MS)) {
  console.error(`invalid --since: ${sinceArg}`);
  process.exit(2);
}
const DENSE_MIN = denseArg ? Number(denseArg) : 3;
if (!Number.isFinite(DENSE_MIN) || DENSE_MIN < 1) {
  console.error(`invalid --dense: ${denseArg}`);
  process.exit(2);
}

const ROOT = process.env.LIRI_DATA_DIR
  ? join(process.env.LIRI_DATA_DIR, 'sessions')
  : join(homedir(), '.pyapp', 'data', 'sessions');

/** 产出型写入工具（与 `streamMessageLifecycle._WRITE_PRODUCTIVE_TOOLS` 同口径） */
const WRITE_PRODUCTIVE_TOOLS = new Set([
  'file_write',
  'write_file',
  'FileWriteTool',
  'file_edit',
  'edit_file',
  'FileEditTool',
]);

interface SessionStat {
  sessionId: string;
  turns: number;
  awaiting: number;
  withSuspendSeq: number;
  saved: number;
  hit: number;
  miss: number;
  /** 待审批占位结果数（每个 = 一张审批卡） */
  pendingResults: number;
  lastTime: number;
  /** 命中上界：严格等式可能成立的 awaiting 回合数 */
  estimateHit: number;
  /** 上界排除原因计数（三种必然不等） */
  estimateMiss: {
    sameRoundTool: number;
    writeHint: number;
    priorHistory: number;
  };
}

interface Totals {
  sessions: number;
  turns: number;
  awaiting: number;
  withSuspendSeq: number;
  saved: number;
  hit: number;
  miss: number;
  missReasons: Record<string, number>;
  estimateHit: number;
  estimateMissSameRound: number;
  estimateMissWriteHint: number;
  estimateMissPriorHistory: number;
}

/** 单会话精简事件（只保留判定所需字段，避免把大载荷留在内存） */
interface MiniEvent {
  kind: 'turn-start' | 'turn-end' | 'call' | 'result' | 'suspension';
  time: number;
  turnNo: number;
  reason?: string;
  callId?: string;
  toolName?: string;
  pending?: boolean;
  isError?: boolean;
  phase?: string;
  missReason?: string;
  hasSuspendSeq?: boolean;
  /** L5 后挂起点只落在 `session/suspension` 上（挂起轮无 `turn/end`） */
  suspendedAtCallSeq?: number;
}

function collectEventLogs(dir: string): string[] {
  const out: string[] = [];
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name === '.trash') continue;
      out.push(...collectEventLogs(join(dir, entry.name)));
    } else if (entry.name === 'events.jsonl') {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

/** `tool/result.data.result` 是 JSON 字符串（对象载荷）⇒ 解析后取 pendingApproval */
function isPendingResult(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  if (!raw.includes('pendingApproval')) return false;
  try {
    const parsed = JSON.parse(raw) as { pendingApproval?: unknown };
    return parsed.pendingApproval === true;
  } catch {
    return false;
  }
}

async function collectMiniEvents(file: string): Promise<MiniEvent[]> {
  const out: MiniEvent[] = [];
  let currentTurn = 0;
  const rl = createInterface({
    input: createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let ev: {
      type?: string;
      time?: number;
      data?: Record<string, unknown>;
    };
    try {
      ev = JSON.parse(line) as typeof ev;
    } catch {
      continue; // 损坏行跳过（只读统计，不修复数据）
    }
    const type = ev.type;
    if (!type) continue;
    const time = typeof ev.time === 'number' ? ev.time : 0;
    if (SINCE_MS > 0 && time < SINCE_MS) continue;
    const data = ev.data ?? {};

    if (type === 'turn/start') {
      currentTurn += 1;
      out.push({ kind: 'turn-start', time, turnNo: currentTurn });
    } else if (type === 'turn/end') {
      out.push({
        kind: 'turn-end',
        time,
        turnNo: currentTurn,
        reason:
          typeof data['terminationReason'] === 'string'
            ? data['terminationReason']
            : undefined,
        hasSuspendSeq: typeof data['suspendedAtCallSeq'] === 'number',
      });
    } else if (type === 'assistant/tool_call') {
      out.push({
        kind: 'call',
        time,
        turnNo: currentTurn,
        callId:
          typeof data['toolCallId'] === 'string'
            ? data['toolCallId']
            : undefined,
        toolName: typeof data['name'] === 'string' ? data['name'] : undefined,
      });
    } else if (type === 'tool/result') {
      out.push({
        kind: 'result',
        time,
        turnNo: currentTurn,
        callId:
          typeof data['toolCallId'] === 'string'
            ? data['toolCallId']
            : undefined,
        pending: isPendingResult(data['result']),
        isError: data['isError'] === true,
      });
    } else if (type === 'session/suspension') {
      out.push({
        kind: 'suspension',
        time,
        turnNo: currentTurn,
        phase: typeof data['phase'] === 'string' ? data['phase'] : undefined,
        missReason:
          typeof data['missReason'] === 'string'
            ? data['missReason']
            : undefined,
        suspendedAtCallSeq:
          typeof data['suspendedAtCallSeq'] === 'number'
            ? data['suspendedAtCallSeq']
            : undefined,
      });
    }
  }
  return out;
}

/**
 * 审批回合（**双口径**，按 turn 去重）：
 *  - L5 前：`turn/end{terminationReason:'awaiting_approval'}`
 *  - L5 后：挂起轮不写 `turn/end`，由 `session/suspension{phase:'suspended'}` 承担
 *
 * 同一条挂起若两种事件都在（L5 前的 `saved` + `turn/end`、或过渡期数据），Set 去重后只算一轮。
 */
function collectAwaitingTurns(events: MiniEvent[]): number[] {
  const turns = new Set<number>();
  for (const e of events) {
    if (e.kind === 'turn-end' && e.reason === 'awaiting_approval') {
      turns.add(e.turnNo);
    } else if (e.kind === 'suspension' && e.phase === 'suspended') {
      turns.add(e.turnNo);
    }
  }
  return [...turns].sort((a, b) => a - b);
}

/** 估算「严格等式**可能**成立」的 awaiting 回合（命中上界，不冒充真实命中） */
function estimateHits(events: MiniEvent[], stat: SessionStat): void {
  const nameByCallId = new Map<string, string>();
  for (const e of events) {
    if (e.kind === 'call' && e.callId && e.toolName) {
      nameByCallId.set(e.callId, e.toolName);
    }
  }

  const awaitingTurns = collectAwaitingTurns(events);

  for (const turnNo of awaitingTurns) {
    const turnEvents = events.filter((e) => e.turnNo === turnNo);
    const pendingIdx = turnEvents.findIndex(
      (e) => e.kind === 'result' && e.pending === true
    );
    if (pendingIdx < 0) continue; // 无占位结果（旧数据/异常）⇒ 不参与估算

    const results = turnEvents.filter((e) => e.kind === 'result');
    // ② 同轮已有工具落定（非 pending 结果）
    const sameRoundTool = results.some(
      (e) => e.pending !== true && e.callId !== undefined
    );
    // ③ 同轮有成功产出型写入（快照多一条交付提示）
    const writeHint = results.some((e) => {
      if (e.pending === true || e.isError === true) return false;
      const name = e.callId ? nameByCallId.get(e.callId) : undefined;
      return name !== undefined && WRITE_PRODUCTIVE_TOOLS.has(name);
    });
    // ④ 更早回合用过工具（流式构建跨轮裁剪）
    const priorHistory = events.some(
      (e) =>
        e.turnNo < turnNo &&
        (e.kind === 'call' || (e.kind === 'result' && e.pending !== true))
    );

    if (sameRoundTool) stat.estimateMiss.sameRoundTool += 1;
    if (writeHint) stat.estimateMiss.writeHint += 1;
    if (priorHistory) stat.estimateMiss.priorHistory += 1;
    if (!sameRoundTool && !writeHint && !priorHistory) {
      stat.estimateHit += 1;
    }
  }
}

function computeStat(events: MiniEvent[], sessionId: string): SessionStat {
  const stat: SessionStat = {
    sessionId,
    turns: 0,
    awaiting: 0,
    withSuspendSeq: 0,
    saved: 0,
    hit: 0,
    miss: 0,
    pendingResults: 0,
    lastTime: 0,
    estimateHit: 0,
    estimateMiss: { sameRoundTool: 0, writeHint: 0, priorHistory: 0 },
  };
  // 审批回合与挂起点都走双口径（L5 前 turn/end、L5 后 session/suspension），按 turn 去重
  const awaitingTurns = collectAwaitingTurns(events);
  const suspendSeqTurns = new Set<number>();
  for (const e of events) {
    if (e.kind === 'turn-end') {
      stat.turns += 1;
      if (e.hasSuspendSeq) suspendSeqTurns.add(e.turnNo);
    } else if (e.kind === 'suspension') {
      // L5（2026-12-12）：挂起轮不再写 turn/end，快照可观测字段并入 `suspended` 事件
      //（`saved` 仅见于历史日志）⇒ 两者同计为"写入过快照的挂起"。
      if (e.phase === 'saved' || e.phase === 'suspended') stat.saved += 1;
      else if (e.phase === 'hit') stat.hit += 1;
      else if (e.phase === 'miss') stat.miss += 1;
      if (e.suspendedAtCallSeq !== undefined) suspendSeqTurns.add(e.turnNo);
    } else if (e.kind === 'result' && e.pending === true) {
      stat.pendingResults += 1;
    }
    stat.lastTime = Math.max(stat.lastTime, e.time);
  }
  stat.awaiting = awaitingTurns.length;
  stat.withSuspendSeq = suspendSeqTurns.size;
  estimateHits(events, stat);
  return stat;
}

function pct(n: number, d: number): string {
  return d > 0 ? `${((n / d) * 100).toFixed(1)}%` : '—';
}

async function main(): Promise<void> {
  const files = collectEventLogs(ROOT);
  const stats: SessionStat[] = [];
  const totals: Totals = {
    sessions: 0,
    turns: 0,
    awaiting: 0,
    withSuspendSeq: 0,
    saved: 0,
    hit: 0,
    miss: 0,
    missReasons: {},
    estimateHit: 0,
    estimateMissSameRound: 0,
    estimateMissWriteHint: 0,
    estimateMissPriorHistory: 0,
  };

  for (const file of files) {
    const events = await collectMiniEvents(file);
    if (events.length === 0) continue;
    // 会话 id 取所在目录名（事件日志按会话分目录）
    const sessionId = file.split(/[\\/]/).slice(-2)[0] ?? file;
    const stat = computeStat(events, sessionId);
    stats.push(stat);
    totals.sessions += 1;
    totals.turns += stat.turns;
    totals.awaiting += stat.awaiting;
    totals.withSuspendSeq += stat.withSuspendSeq;
    totals.saved += stat.saved;
    totals.hit += stat.hit;
    totals.miss += stat.miss;
    totals.estimateHit += stat.estimateHit;
    totals.estimateMissSameRound += stat.estimateMiss.sameRoundTool;
    totals.estimateMissWriteHint += stat.estimateMiss.writeHint;
    totals.estimateMissPriorHistory += stat.estimateMiss.priorHistory;
    for (const e of events) {
      if (e.kind === 'suspension' && e.phase === 'miss') {
        const reason = e.missReason ?? '<none>';
        totals.missReasons[reason] = (totals.missReasons[reason] ?? 0) + 1;
      }
    }
  }

  const dense = stats
    .filter((s) => s.awaiting >= DENSE_MIN)
    .sort((a, b) => b.awaiting - a.awaiting || b.lastTime - a.lastTime)
    .slice(0, 10);

  const probeTotal = totals.hit + totals.miss;
  const report = {
    root: ROOT,
    since: SINCE_MS > 0 ? new Date(SINCE_MS).toISOString() : null,
    denseMin: DENSE_MIN,
    files: files.length,
    switchInScriptEnv:
      process.env['FEATURE_APPROVAL_CALL_SUSPEND'] ?? '<unset>',
    totals: {
      ...totals,
      awaitingRate: pct(totals.awaiting, totals.turns),
      hitRate: pct(totals.hit, probeTotal),
      probeTotal,
      estimateHitUpperBound: pct(totals.estimateHit, totals.awaiting),
    },
    denseSessions: dense,
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('=== S2-b-1 观察读数（审批调用级挂起） ===');
  console.log(
    `扫描 ${files.length} 个事件日志（since=${report.since ?? '全量'}）；` +
      `脚本环境 FEATURE_APPROVAL_CALL_SUSPEND=${report.switchInScriptEnv}（阅读数以事件为准）`
  );
  console.log(
    `回合：total=${totals.turns} awaiting=${totals.awaiting} (${pct(
      totals.awaiting,
      totals.turns
    )}) 带 suspendedAtCallSeq=${totals.withSuspendSeq}`
  );
  console.log(
    `快照：saved=${totals.saved} hit=${totals.hit} miss=${totals.miss}` +
      `（hit 比例=${pct(totals.hit, probeTotal)}，样本=${probeTotal}）`
  );
  const reasons = Object.entries(totals.missReasons)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
  console.log(`miss 原因：${reasons || '—'}`);
  console.log(
    `命中上界（严格等式可能成立）：${totals.estimateHit}/${totals.awaiting}` +
      ` (${pct(totals.estimateHit, totals.awaiting)})；` +
      `必然不等——同轮工具=${totals.estimateMissSameRound}` +
      ` 写入提示=${totals.estimateMissWriteHint}` +
      ` 历史跨轮=${totals.estimateMissPriorHistory}` +
      '（互有重叠，不可相加）'
  );
  console.log('');
  if (dense.length === 0) {
    console.log(`审批密集会话（awaiting ≥ ${DENSE_MIN}）：无`);
    return;
  }
  console.log(`审批密集会话（awaiting ≥ ${DENSE_MIN}，Top ${dense.length}）：`);
  console.log(
    'sessionId\t回合\tawaiting\t上界命中\tsaved\thit\tmiss\t待审批占位'
  );
  for (const s of dense) {
    console.log(
      `${s.sessionId}\t${s.turns}\t${s.awaiting}\t${s.estimateHit}` +
        `\t${s.saved}\t${s.hit}\t${s.miss}\t${s.pendingResults}`
    );
  }
}

void main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
