/**
 * Phase D（XLA correctness spec）：结构化自检 Harness — 固定 schema、跨轮基线对比、
 * finding 指纹/Issue 去重、修复窗口切分。纯函数、只读、不扫描整份日志。
 */
import { createHash } from 'node:crypto';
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
  for (const field of [
    'runId',
    'repoCommit',
    'daemonBuildCommit',
  ] as const) {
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
        !['config', 'code', 'performance', 'test'].includes(
          String(f.category)
        )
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
