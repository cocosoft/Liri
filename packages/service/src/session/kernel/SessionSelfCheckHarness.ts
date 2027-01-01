/**
 * Phase D（XLA correctness spec）：结构化自检 Harness — 固定 schema、跨轮基线对比、
 * finding 指纹/Issue 去重、修复窗口切分。纯函数、只读、不扫描整份日志。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { redactSensitiveText } from './SessionCanonicalDigest';

export const SELF_CHECK_SCHEMA_VERSION = 1;

export type SelfCheckCategory = 'config' | 'code' | 'performance' | 'test';
export type SelfCheckSeverity = 'info' | 'warn' | 'critical';
export type SelfCheckFindingStatus = 'open' | 'fixed';

export interface SelfCheckFinding {
  fingerprint: string;
  issueId?: string;
  category: SelfCheckCategory;
  severity: SelfCheckSeverity;
  status?: SelfCheckFindingStatus;
  title: string;
  evidence: string;
  falsifyCondition?: string;
  firstSeenAt: string;
}

export interface SelfCheckProbeResult {
  name: string;
  ok: boolean;
  summary: string;
  metrics?: Record<string, number | string | boolean>;
}

export interface SelfCheckWindow {
  start: string;
  end: string;
  afterCommit?: string;
}

export interface SelfCheckRun {
  schemaVersion: number;
  runId: string;
  repoCommit: string;
  daemonBuildCommit: string;
  window: SelfCheckWindow;
  probes: SelfCheckProbeResult[];
  findings: SelfCheckFinding[];
}

export interface SelfCheckFindingInput {
  fingerprint?: string;
  issueId?: string;
  category: SelfCheckCategory;
  severity: SelfCheckSeverity;
  title: string;
  evidence: string;
  falsifyCondition?: string;
  firstSeenAt: string;
  status?: SelfCheckFindingStatus;
}

export function buildFindingFingerprint(input: {
  scope: string;
  key: string;
}): string {
  return createHash('sha256')
    .update(`${input.scope}:${input.key}`)
    .digest('hex')
    .slice(0, 16);
}

export function createSelfCheckRun(input: {
  repoCommit: string;
  daemonBuildCommit: string;
  window: SelfCheckWindow;
  probes: SelfCheckProbeResult[];
  findings: SelfCheckFindingInput[];
}): SelfCheckRun {
  const findings: SelfCheckFinding[] = input.findings.map((f) => {
    const fingerprint =
      f.fingerprint ??
      buildFindingFingerprint({ scope: f.category, key: f.title });
    return {
      ...f,
      fingerprint,
      title: redactSensitiveText(f.title),
      evidence: redactSensitiveText(f.evidence),
      ...(f.falsifyCondition
        ? { falsifyCondition: redactSensitiveText(f.falsifyCondition) }
        : {}),
    };
  });
  const runId = createHash('sha256')
    .update(
      JSON.stringify({
        repoCommit: input.repoCommit,
        daemonBuildCommit: input.daemonBuildCommit,
        window: input.window,
        probes: input.probes,
        findings: findings.map((f) => [f.fingerprint, f.status ?? 'open']),
      })
    )
    .digest('hex')
    .slice(0, 16);
  return {
    schemaVersion: SELF_CHECK_SCHEMA_VERSION,
    runId,
    repoCommit: input.repoCommit,
    daemonBuildCommit: input.daemonBuildCommit,
    window: input.window,
    probes: input.probes,
    findings,
  };
}

/** 固定 schema 校验；返回问题列表（空数组 = 合法）。 */
export function validateSelfCheckRun(value: unknown): string[] {
  const errors: string[] = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return ['run 必须是对象'];
  }
  const run = value as Record<string, unknown>;
  if (run.schemaVersion !== SELF_CHECK_SCHEMA_VERSION) {
    errors.push('schemaVersion 必须为 1');
  }
  for (const field of ['runId', 'repoCommit', 'daemonBuildCommit'] as const) {
    if (typeof run[field] !== 'string' || !String(run[field]).trim()) {
      errors.push(`${field} 必须是非空字符串`);
    }
  }
  if (!run.window || typeof run.window !== 'object') {
    errors.push('window 必须是对象');
  } else {
    const w = run.window as Record<string, unknown>;
    if (typeof w.start !== 'string' || typeof w.end !== 'string') {
      errors.push('window.start/end 必须是字符串');
    }
  }
  if (!Array.isArray(run.probes)) errors.push('probes 必须是数组');
  if (!Array.isArray(run.findings)) {
    errors.push('findings 必须是数组');
  } else {
    for (const [i, raw] of (run.findings as unknown[]).entries()) {
      if (!raw || typeof raw !== 'object') {
        errors.push(`findings[${i}] 必须是对象`);
        continue;
      }
      const f = raw as Record<string, unknown>;
      for (const field of [
        'fingerprint',
        'title',
        'evidence',
        'firstSeenAt',
      ] as const) {
        if (typeof f[field] !== 'string' || !String(f[field]).trim()) {
          errors.push(`findings[${i}].${field} 必须是非空字符串`);
        }
      }
      if (
        !['config', 'code', 'performance', 'test'].includes(String(f.category))
      ) {
        errors.push(`findings[${i}].category 非法`);
      }
      if (!['info', 'warn', 'critical'].includes(String(f.severity))) {
        errors.push(`findings[${i}].severity 非法`);
      }
    }
  }
  return errors;
}

export type BaselineClassification =
  | 'new'
  | 'still_open'
  | 'fixed'
  | 'regressed'
  | 'stale';

export interface BaselineDiffEntry {
  fingerprint: string;
  status: BaselineClassification;
  issueId?: string;
  title: string;
  previous?: SelfCheckFinding;
  current?: SelfCheckFinding;
}

export interface BaselineDiffResult {
  entries: BaselineDiffEntry[];
  summary: Record<BaselineClassification, number>;
}

/** 跨轮基线对比：区分 new/still_open/fixed/regressed/stale。 */
export function compareSelfCheckRuns(
  previous: SelfCheckRun | null,
  current: SelfCheckRun
): BaselineDiffResult {
  const prevMap = new Map(
    (previous?.findings ?? []).map((f) => [f.fingerprint, f])
  );
  const curMap = new Map(current.findings.map((f) => [f.fingerprint, f]));
  const entries: BaselineDiffEntry[] = [];
  for (const [fingerprint, cur] of curMap) {
    const prev = prevMap.get(fingerprint);
    let status: BaselineClassification;
    if (!prev) status = 'new';
    else if ((prev.status ?? 'open') === 'fixed') status = 'regressed';
    else status = 'still_open';
    entries.push({
      fingerprint,
      status,
      ...(cur.issueId ? { issueId: cur.issueId } : {}),
      title: cur.title,
      previous: prev,
      current: cur,
    });
  }
  for (const [fingerprint, prev] of prevMap) {
    if (curMap.has(fingerprint)) continue;
    entries.push({
      fingerprint,
      status: (prev.status ?? 'open') === 'fixed' ? 'stale' : 'fixed',
      ...(prev.issueId ? { issueId: prev.issueId } : {}),
      title: prev.title,
      previous: prev,
    });
  }
  const summary: Record<BaselineClassification, number> = {
    new: 0,
    still_open: 0,
    fixed: 0,
    regressed: 0,
    stale: 0,
  };
  for (const e of entries) summary[e.status] += 1;
  entries.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
  return { entries, summary };
}

/** 修复提交时间切分：丢弃 firstSeenAt 早于 afterCommit 的预修复窗口证据。 */
export function filterFindingsAfterCommit(
  findings: readonly SelfCheckFinding[],
  afterCommitIso: string
): { kept: SelfCheckFinding[]; droppedBeforeFix: SelfCheckFinding[] } {
  const cutoff = Date.parse(afterCommitIso);
  if (!Number.isFinite(cutoff)) {
    return { kept: [...findings], droppedBeforeFix: [] };
  }
  const kept: SelfCheckFinding[] = [];
  const droppedBeforeFix: SelfCheckFinding[] = [];
  for (const finding of findings) {
    const ts = Date.parse(finding.firstSeenAt);
    if (Number.isFinite(ts) && ts < cutoff) droppedBeforeFix.push(finding);
    else kept.push(finding);
  }
  return { kept, droppedBeforeFix };
}

export interface BoundedLogScanOptions {
  filePath: string;
  since?: string;
  until?: string;
  maxLines?: number;
  maxBytes?: number;
}

export interface BoundedLogScanResult {
  filePath: string;
  scannedLines: number;
  errorCount: number;
  warnCount: number;
  truncated: boolean;
  samples: Array<{ line: number; level: string; snippet: string }>;
}

/**
 * 日志兜底扫描（有界）：只读单个指定文件，按 maxBytes 取尾部、按 maxLines 截断，
 * 不递归目录；输出脱敏摘要，避免自检再次触发 99–121s 深扫/大内存。
 */
export async function scanLogBounded(
  options: BoundedLogScanOptions
): Promise<BoundedLogScanResult> {
  const maxLines = Math.max(1, options.maxLines ?? 500);
  const maxBytes = Math.max(1024, options.maxBytes ?? 512 * 1024);
  const raw = await fs.readFile(options.filePath, 'utf-8');
  const truncated = Buffer.byteLength(raw, 'utf-8') > maxBytes;
  const text = truncated ? raw.slice(-maxBytes) : raw;
  const lines = text.split(/\r?\n/);
  const start = Math.max(0, lines.length - maxLines);
  const selected = lines.slice(start);
  const sinceMs = options.since ? Date.parse(options.since) : NaN;
  const untilMs = options.until ? Date.parse(options.until) : NaN;
  let errorCount = 0;
  let warnCount = 0;
  const samples: Array<{ line: number; level: string; snippet: string }> = [];
  for (let i = 0; i < selected.length; i++) {
    const line = selected[i]!;
    if (!line.trim()) continue;
    let level = '';
    let timestamp = '';
    try {
      const parsed = JSON.parse(line) as { level?: string; timestamp?: string };
      level = String(parsed.level ?? '').toLowerCase();
      timestamp = String(parsed.timestamp ?? '');
    } catch {
      // @ignore-catch — 非 JSON 日志行按 error/warn 文本兜底解析
      if (/error/i.test(line)) level = 'error';
      else if (/warn/i.test(line)) level = 'warn';
    }
    if (level === 'error' || level === 'warning' || level === 'warn') {
      if (Number.isFinite(sinceMs) || Number.isFinite(untilMs)) {
        const ts = Date.parse(timestamp);
        if (!Number.isFinite(ts)) continue;
        if (Number.isFinite(sinceMs) && ts < sinceMs) continue;
        if (Number.isFinite(untilMs) && ts > untilMs) continue;
      }
      if (level === 'error') errorCount += 1;
      else warnCount += 1;
      if (samples.length < 5) {
        samples.push({
          line: start + i + 1,
          level,
          snippet: redactSensitiveText(line).slice(0, 300),
        });
      }
    }
  }
  return {
    filePath: options.filePath,
    scannedLines: selected.length,
    errorCount,
    warnCount,
    truncated,
    samples,
  };
}

export interface RuntimeHealthLike {
  at?: string;
  buildCommit?: string;
  startedAt?: string;
  rssMb?: number;
  heapUsedMb?: number;
  heapTotalMb?: number;
  externalMb?: number;
  heapOverTotal?: boolean;
  eventLoopLagMs?: number;
  memoryPressure?: string;
  pressureSignals?: string[];
}

/** 结构化 sessions lite 探针：量化会话列表规模/归档/未读，避免自检靠全量日志猜测。 */
export function evaluateSessionsLiteProbe(
  sessions: readonly Record<string, unknown>[]
): SelfCheckProbeResult {
  let archived = 0;
  let unread = 0;
  let missingId = 0;
  for (const s of sessions) {
    if (typeof s.id !== 'string' || !s.id) missingId += 1;
    const metadata = s.metadata;
    const archivedAt =
      typeof s.archivedAt === 'string'
        ? s.archivedAt
        : typeof (metadata as Record<string, unknown> | undefined)
              ?.archivedAt === 'string'
          ? String((metadata as Record<string, unknown>).archivedAt)
          : '';
    if (archivedAt) archived += 1;
    if (s.hasUnread === true) unread += 1;
  }
  return {
    name: 'sessions.lite',
    ok: missingId === 0,
    summary: `sessions=${sessions.length} archived=${archived} unread=${unread} missingId=${missingId}`,
    metrics: {
      sessions: sessions.length,
      archived,
      unread,
      missingId,
    },
  };
}

/** 将 runtime-health 采样转成结构化探针与 findings（纯函数，供自检 CLI/测试复用）。 */
export function evaluateRuntimeHealthProbes(health: RuntimeHealthLike): {
  probes: SelfCheckProbeResult[];
  findings: SelfCheckFindingInput[];
} {
  const at = health.at ?? new Date().toISOString();
  const findings: SelfCheckFindingInput[] = [];
  const probes: SelfCheckProbeResult[] = [
    {
      name: 'runtime-health.pressure',
      ok: (health.pressureSignals?.length ?? 0) === 0,
      summary: `memoryPressure=${health.memoryPressure ?? 'unknown'} signals=${
        health.pressureSignals?.join(',') ?? ''
      }`,
      metrics: {
        signalCount: health.pressureSignals?.length ?? 0,
        ...(health.memoryPressure
          ? { memoryPressure: health.memoryPressure }
          : {}),
      },
    },
    {
      name: 'runtime-health.rss',
      ok: (health.rssMb ?? 0) < 2000,
      summary: `rssMb=${health.rssMb ?? 'unknown'}`,
      metrics: {
        ...(typeof health.rssMb === 'number' ? { rssMb: health.rssMb } : {}),
      },
    },
    {
      name: 'runtime-health.heap',
      ok: health.heapOverTotal !== true,
      summary: `heapUsedMb=${health.heapUsedMb ?? 'unknown'} heapTotalMb=${
        health.heapTotalMb ?? 'unknown'
      } heapOverTotal=${health.heapOverTotal === true}`,
      metrics: {
        ...(typeof health.heapUsedMb === 'number'
          ? { heapUsedMb: health.heapUsedMb }
          : {}),
        ...(typeof health.heapTotalMb === 'number'
          ? { heapTotalMb: health.heapTotalMb }
          : {}),
      },
    },
  ];
  if ((health.rssMb ?? 0) >= 2000) {
    findings.push({
      fingerprint: buildFindingFingerprint({
        scope: 'runtime-health',
        key: 'rss>=2000',
      }),
      category: 'performance',
      severity: 'warn',
      title: '运行时 RSS 达到/超过 2000MB',
      evidence: `at=${at} rssMb=${health.rssMb}`,
      falsifyCondition:
        '采样瞬时波动或压测环境；修复后连续采样 < 2000MB 即视为已恢复',
      firstSeenAt: at,
    });
  }
  if (health.heapOverTotal === true) {
    findings.push({
      fingerprint: buildFindingFingerprint({
        scope: 'runtime-health',
        key: 'heapUsed>heapTotal',
      }),
      category: 'performance',
      severity: 'info',
      title: 'heapUsed 高于 heapTotal（external/arrayBuffers 占比需关注）',
      evidence: `at=${at} heapUsedMb=${health.heapUsedMb} heapTotalMb=${health.heapTotalMb} externalMb=${health.externalMb}`,
      falsifyCondition:
        'Bun 运行时外部内存/untyped slots 统计口径差异；压测验证持续增长才判定泄漏',
      firstSeenAt: at,
    });
  }
  if ((health.pressureSignals?.length ?? 0) > 0) {
    findings.push({
      fingerprint: buildFindingFingerprint({
        scope: 'runtime-health',
        key: `pressureSignals:${[...(health.pressureSignals ?? [])].sort().join(',')}`,
      }),
      category: 'performance',
      severity: 'warn',
      title: '运行时存在内存压力信号',
      evidence: `at=${at} memoryPressure=${health.memoryPressure ?? ''} signals=${(health.pressureSignals ?? []).join(',')}`,
      falsifyCondition:
        '瞬时压力或外部内存统计口径；压力恢复并连续采样无信号即视为已恢复',
      firstSeenAt: at,
    });
  }
  return { probes, findings };
}

/** 结构化 health/report 探针（components/memory/sessionKernel/eventLog 概览）。 */
export function evaluateHealthReportProbe(
  report: Record<string, unknown>
): SelfCheckProbeResult {
  const components = Array.isArray(report.components)
    ? report.components.length
    : report.components && typeof report.components === 'object'
      ? Object.keys(report.components as Record<string, unknown>).length
      : 0;
  const status = report.status;
  const statusText =
    typeof status === 'string'
      ? status
      : status && typeof status === 'object'
        ? JSON.stringify(status).slice(0, 100)
        : 'unknown';
  return {
    name: 'health.report',
    ok:
      !String(statusText).toLowerCase().includes('error') &&
      !String(statusText).toLowerCase().includes('unhealthy'),
    summary: `status=${statusText} components=${components} memory=${Boolean(report.memory)} sessionKernel=${Boolean(report.sessionKernel)} eventLog=${Boolean(report.eventLog)}`,
    metrics: {
      components,
      hasMemory: Boolean(report.memory),
      hasSessionKernel: Boolean(report.sessionKernel),
      hasEventLog: Boolean(report.eventLog),
    },
  };
}

/**
 * 结构化只读自检入口：读取 runtime-health JSON，与基线对比并原子更新基线台账。
 * - 只读探针文件，基线仅写指定 baselinePath；
 * - 已修复项在基线中保留为 fixed，下次再次命中会被 classify 为 regressed。
 */
export async function runRuntimeHealthSelfCheck(input: {
  healthFilePath: string;
  baselinePath?: string;
  repoCommit: string;
  daemonBuildCommit?: string;
  window?: { start: string; end: string; afterCommit?: string };
  logScan?: BoundedLogScanOptions;
  /** 可选：GET /v1/sessions?lite=true 的结构化结果（CLI 通过 --api 注入） */
  sessionsLite?: readonly Record<string, unknown>[];
  /** 可选：GET /v1/health/report 的结构化结果 */
  healthReport?: Record<string, unknown>;
  now?: string;
}): Promise<{
  run: SelfCheckRun;
  diff: BaselineDiffResult;
  baselinePath?: string;
  logScan?: BoundedLogScanResult;
}> {
  const raw = await fs.readFile(input.healthFilePath, 'utf-8');
  const health = JSON.parse(raw) as RuntimeHealthLike;
  const at = input.now ?? health.at ?? new Date().toISOString();
  const { probes, findings } = evaluateRuntimeHealthProbes(health);
  const window = input.window ?? { start: at, end: at };
  const allFindings = [...findings];
  if (input.sessionsLite) {
    const sessionsProbe = evaluateSessionsLiteProbe(input.sessionsLite);
    probes.push(sessionsProbe);
    const missingId = sessionsProbe.metrics?.missingId;
    if (typeof missingId === 'number' && missingId > 0) {
      allFindings.push({
        fingerprint: buildFindingFingerprint({
          scope: 'sessions-lite',
          key: 'missing-id',
        }),
        category: 'code',
        severity: 'warn',
        title: 'sessions.lite 返回缺失 id 的会话条目',
        evidence: `at=${at} sessions=${sessionsProbe.metrics?.sessions} missingId=${missingId}`,
        falsifyCondition:
          '上游 lite 投影字段改名或旧版本数据；修复投影后应归零',
        firstSeenAt: at,
      });
    }
  }
  if (input.healthReport) {
    const healthProbe = evaluateHealthReportProbe(input.healthReport);
    probes.push(healthProbe);
    if (!healthProbe.ok) {
      allFindings.push({
        fingerprint: buildFindingFingerprint({
          scope: 'health-report',
          key: `status-not-ok`,
        }),
        category: 'code',
        severity: 'warn',
        title: 'GET /v1/health/report 状态非健康',
        evidence: `at=${at} ${healthProbe.summary}`,
        falsifyCondition:
          '组件处于预期降级配置（如外部服务未启动）；配置修复后应恢复',
        firstSeenAt: at,
      });
    }
  }
  let logScanResult: BoundedLogScanResult | undefined;
  if (input.logScan) {
    logScanResult = await scanLogBounded(input.logScan);
    probes.push({
      name: 'log-scan.bounded',
      ok: logScanResult.errorCount === 0,
      summary: `scannedLines=${logScanResult.scannedLines} errors=${logScanResult.errorCount} warns=${logScanResult.warnCount} truncated=${logScanResult.truncated}`,
      metrics: {
        scannedLines: logScanResult.scannedLines,
        errorCount: logScanResult.errorCount,
        warnCount: logScanResult.warnCount,
        truncated: logScanResult.truncated,
      },
    });
    if (logScanResult.errorCount > 0) {
      allFindings.push({
        fingerprint: buildFindingFingerprint({
          scope: 'log-scan',
          key: `errors>=1:${input.logScan.filePath}`,
        }),
        category: 'code',
        severity: 'warn',
        title: '自检窗口日志出现 error',
        evidence: `errors=${logScanResult.errorCount} warns=${logScanResult.warnCount} samples=${logScanResult.samples
          .filter((s) => s.level === 'error')
          .map((s) => s.snippet)
          .join(' | ')}`,
        falsifyCondition:
          '历史窗口/旋转日志噪声；修复提交之后仍持续出现才判定未修复',
        firstSeenAt: at,
      });
    }
  }
  // 修复窗口切分：window.afterCommit 早于 firstSeenAt 的 finding 视为修复前证据，丢弃
  const afterCommitMs = window.afterCommit
    ? Date.parse(window.afterCommit)
    : NaN;
  const keptFindings = Number.isFinite(afterCommitMs)
    ? allFindings.filter((f) => {
        const ts = Date.parse(f.firstSeenAt);
        return !Number.isFinite(ts) || ts >= afterCommitMs;
      })
    : allFindings;
  const current = createSelfCheckRun({
    repoCommit: input.repoCommit,
    daemonBuildCommit:
      input.daemonBuildCommit ?? health.buildCommit ?? 'unknown',
    window,
    probes,
    findings: keptFindings,
  });
  let previous: SelfCheckRun | null = null;
  if (input.baselinePath) {
    try {
      const prevRaw = await fs.readFile(input.baselinePath, 'utf-8');
      const parsed = JSON.parse(prevRaw) as SelfCheckRun;
      if (validateSelfCheckRun(parsed).length === 0) previous = parsed;
    } catch {
      // @ignore-catch — 基线不存在/损坏视为首次运行
      // 基线不存在/损坏 ⇒ 首次运行（只创建新基线）
    }
  }
  const diff = compareSelfCheckRuns(previous, current);
  if (input.baselinePath) {
    const currentFps = new Set(current.findings.map((f) => f.fingerprint));
    const fixedCarry = (previous?.findings ?? [])
      .filter((f) => !currentFps.has(f.fingerprint))
      .map((f) => ({ ...f, status: 'fixed' as const }));
    const ledger: SelfCheckRun = {
      ...current,
      findings: [...current.findings, ...fixedCarry],
    };
    await fs
      .mkdir(input.baselinePath.replace(/[\\/][^\\/]+$/, ''), {
        recursive: true,
      })
      .catch(() => {});
    await fs.writeFile(
      input.baselinePath,
      `${JSON.stringify(ledger, null, 2)}\n`,
      'utf-8'
    );
  }
  return {
    run: current,
    diff,
    ...(input.baselinePath ? { baselinePath: input.baselinePath } : {}),
    ...(logScanResult ? { logScan: logScanResult } : {}),
  };
}

/** 去重/复验台账：同指纹合并，已关闭 issue 不重复生成 finding 条目。 */
export function dedupeFindingsByFingerprint(
  findings: readonly SelfCheckFinding[]
): {
  unique: SelfCheckFinding[];
  duplicates: Array<{ fingerprint: string; keptIssueId?: string }>;
} {
  const map = new Map<string, SelfCheckFinding>();
  const duplicates: Array<{ fingerprint: string; keptIssueId?: string }> = [];
  for (const f of findings) {
    const existing = map.get(f.fingerprint);
    if (!existing) {
      map.set(f.fingerprint, f);
      continue;
    }
    duplicates.push({
      fingerprint: f.fingerprint,
      ...(existing.issueId ? { keptIssueId: existing.issueId } : {}),
    });
    if (!existing.issueId && f.issueId) {
      map.set(f.fingerprint, { ...existing, issueId: f.issueId });
    }
  }
  return { unique: [...map.values()], duplicates };
}
