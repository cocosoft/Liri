import { describe, expect, test } from 'bun:test';
import {
  bisectFirstDivergentMessageIndex,
  computeCanonicalSessionDigest,
  diffCanonicalSessionDigests,
  redactSensitiveText,
  renderSessionDiffReportHtml,
} from '@modules/session/kernel/SessionCanonicalDigest';
import { evaluateCanonicalBaselines } from '@modules/session/kernel/SessionCanonicalBaseline';
import {
  generateLegalSessionEvents,
  verifyGeneratedSessionEvents,
  generateLegalSessionOperations,
  verifyGeneratedSessionOperations,
  createHermeticSessionFixture,
} from '@modules/session/kernel/SessionEventGenerator';
import {
  compareSelfCheckRuns,
  createSelfCheckRun,
  dedupeFindingsByFingerprint,
  filterFindingsAfterCommit,
  validateSelfCheckRun,
} from '@modules/session/kernel/SessionSelfCheckHarness';

const msgs = (text = 'world') => [
  { id: 'u1', role: 'user', content: 'hello', timestamp: 1 },
  {
    id: 'a1',
    role: 'assistant',
    content: text,
    blocks: [{ type: 'text', content: text }],
    metadata: { finishReason: 'stop' },
    timestamp: 2,
  },
];
const digest = (text = 'world', extra: Record<string, unknown> = {}) =>
  computeCanonicalSessionDigest({
    sessionId: 's1',
    generation: 1,
    lastSeq: 4,
    eventCount: 4,
    messages: msgs(text),
    ...extra,
  });

describe('Phase A 会话 canonical digest 与差分预言机', () => {
  test('时间戳/UI-only 字段不改变 digest，正文变化产生首个内容分歧', () => {
    const a = digest('world');
    const b = computeCanonicalSessionDigest({
      sessionId: 's1',
      generation: 1,
      lastSeq: 4,
      eventCount: 4,
      messages: [
        { id: 'u1', role: 'user', content: 'hello', timestamp: 999, uiOnly: 1 },
        {
          id: 'a1',
          role: 'assistant',
          content: 'world',
          blocks: [
            { type: 'text', content: 'world', id: 'different-render-id' },
          ],
          metadata: { finishReason: 'stop', transientUi: true },
          timestamp: 888,
        },
      ],
    });
    expect(b.messages).toEqual(a.messages);
    expect(b.digest).toBe(a.digest);

    const c = digest('changed');
    const report = diffCanonicalSessionDigests(a, c);
    expect(report.equal).toBe(false);
    expect(report.firstDivergence).toMatchObject({
      kind: 'content-mismatch',
      index: 1,
      messageId: 'a1',
      field: 'contentHash',
    });
    expect(report.headerDiffs).toEqual(
      [{ field: 'messageCount', left: 2, right: 2 }].filter(() => false)
    );
  });

  test('二分定位首个分歧下标且报告 HTML 转义', () => {
    const left = digest('world').messages;
    const right = digest('changed').messages;
    const found = bisectFirstDivergentMessageIndex(left, right);
    expect(found.index).toBe(1);
    expect(found.comparisons).toBeLessThanOrEqual(2);

    const report = diffCanonicalSessionDigests(
      digest('world'),
      digest('changed')
    );
    const html = renderSessionDiffReportHtml({
      ...report,
      firstDivergence: {
        ...report.firstDivergence!,
        messageId: '<script>x</script>',
      },
    });
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>x</script>');
    expect(
      redactSensitiveText('Authorization: Bearer abcdef123456')
    ).not.toContain('abcdef123456');
  });

  test('基线 fast→slow 短路：首个相等即跳过后续慢路径，否则保留首个 fail 报告', () => {
    const same = digest('world');
    const changed = digest('changed');
    const fastPass = evaluateCanonicalBaselines([
      { name: 'cache-vs-cold', kind: 'cache-vs-cold', left: same, right: same },
      {
        name: 'kernel-vs-reference',
        kind: 'kernel-vs-reference',
        left: same,
        right: changed,
      },
      {
        name: 'cold-vs-incremental',
        kind: 'cold-vs-incremental',
        left: same,
        right: changed,
      },
    ]);
    expect(fastPass.passedBaseline).toBe('cache-vs-cold');
    expect(fastPass.passedKind).toBe('cache-vs-cold');
    expect(fastPass.results.map((r) => r.status)).toEqual([
      'pass',
      'skipped',
      'skipped',
    ]);
    expect(fastPass.results[1]?.report).toBeUndefined();

    const secondPass = evaluateCanonicalBaselines([
      {
        name: 'cache-vs-cold',
        kind: 'cache-vs-cold',
        left: same,
        right: changed,
      },
      {
        name: 'kernel-vs-reference',
        kind: 'kernel-vs-reference',
        left: same,
        right: same,
      },
      {
        name: 'cold-vs-incremental',
        kind: 'cold-vs-incremental',
        left: same,
        right: changed,
      },
    ]);
    expect(secondPass.passedBaseline).toBe('kernel-vs-reference');
    expect(secondPass.results.map((r) => r.status)).toEqual([
      'fail',
      'pass',
      'skipped',
    ]);
    expect(secondPass.results[0]?.report?.firstDivergence?.kind).toBe(
      'content-mismatch'
    );

    const allFail = evaluateCanonicalBaselines([
      {
        name: 'cache-vs-cold',
        kind: 'cache-vs-cold',
        left: same,
        right: changed,
      },
      {
        name: 'kernel-vs-reference',
        kind: 'kernel-vs-reference',
        left: same,
        right: changed,
      },
    ]);
    expect(allFail.passedBaseline).toBeUndefined();
    expect(allFail.results.every((r) => r.status === 'fail')).toBe(true);
  });

  test('标题/计数 header 不一致也被识别', () => {
    const a = digest('world');
    const b = computeCanonicalSessionDigest({
      sessionId: 's1',
      generation: 2,
      lastSeq: 4,
      eventCount: 4,
      messages: msgs('world'),
    });
    const report = diffCanonicalSessionDigests(a, b);
    expect(report.equal).toBe(false);
    expect(report.headerDiffs.some((d) => d.field === 'generation')).toBe(true);
    expect(report.firstDivergence?.kind).toBe('header-mismatch');
  });
});

describe('Phase B 合法事件生成器', () => {
  test('多 seed 合成事件满足契约与工具声明/结果配对', () => {
    for (const seed of [1, 2, 3, 42, 99]) {
      const events = generateLegalSessionEvents({
        seed,
        turns: 3,
        includeApproval: true,
        includeCompaction: true,
      });
      expect(verifyGeneratedSessionEvents(events)).toEqual({
        ok: true,
        violations: [],
      });
      expect(events.some((e) => e.type === 'turn/start')).toBe(true);
      expect(events.filter((e) => e.type === 'turn/start').length).toBe(3);
      expect(events.filter((e) => e.type === 'turn/end').length).toBe(3);
      expect(events.some((e) => e.type === 'context/compaction')).toBe(true);
    }
  });

  test('合法边界模板：空会话/标题/工作区/工具失败/中断/操作脚本', () => {
    expect(
      verifyGeneratedSessionEvents(
        generateLegalSessionEvents({ seed: 1, turns: 0 })
      )
    ).toEqual({ ok: true, violations: [] });
    const boundary = generateLegalSessionEvents({
      seed: 7,
      turns: 1,
      includeTitleRename: true,
      includeWorkspaceMeta: true,
      includeToolFailure: true,
      includeInterrupt: true,
    });
    expect(verifyGeneratedSessionEvents(boundary).ok).toBe(true);
    expect(boundary.some((e) => e.type === 'session/title')).toBe(true);
    expect(boundary.some((e) => e.type === 'session/workspace_changed')).toBe(
      true
    );
    expect(
      boundary.some(
        (e) =>
          e.type === 'tool/result' &&
          (e.data as { isError?: boolean }).isError === true
      )
    ).toBe(true);
    const end = boundary.find((e) => e.type === 'turn/end');
    expect(
      (end?.data as { finishReason?: string } | undefined)?.finishReason
    ).toBe('canceled');

    const ops = generateLegalSessionOperations({ seed: 42, includeAll: true });
    expect(verifyGeneratedSessionOperations(ops)).toEqual({
      ok: true,
      violations: [],
    });
    expect(ops.map((o) => o.kind)).toEqual([
      'title',
      'workspace',
      'work_mode',
      'section',
      'project_scope',
      'temporary',
      'approval',
      'compaction',
      'fork',
      'archive',
      'delete',
      'restore',
    ]);
    expect(
      verifyGeneratedSessionOperations(
        generateLegalSessionOperations({ seed: 1, includeAll: true })
      ).ok
    ).toBe(true);
    const badEvents = boundary.map((e, i) =>
      i === 0 ? { ...e, schemaVersion: 2 as const } : e
    );
    expect(verifyGeneratedSessionEvents(badEvents as typeof boundary).ok).toBe(
      false
    );
    const fixture = createHermeticSessionFixture(
      generateLegalSessionEvents({ seed: 9, sessionId: 's-fixture', turns: 2 })
    );
    expect(fixture.schemaVersion).toBe(1);
    expect(fixture.sessionId).toBe('s-fixture');
    expect(fixture.eventCount).toBe(fixture.events.length);
    expect(fixture.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(
      createHermeticSessionFixture(
        generateLegalSessionEvents({
          seed: 9,
          sessionId: 's-fixture',
          turns: 2,
        })
      ).digest
    ).toBe(fixture.digest);
  });
});

describe('Phase D 结构化自检 Harness', () => {
  const makeRun = (
    findings: Array<{
      fingerprint: string;
      issueId?: string;
      status?: 'open' | 'fixed';
      firstSeenAt?: string;
    }>
  ) =>
    createSelfCheckRun({
      repoCommit: 'abc1234',
      daemonBuildCommit: 'abc1234',
      window: { start: '2027-01-01T00:00:00Z', end: '2027-01-01T01:00:00Z' },
      probes: [{ name: 'runtime-health', ok: true, summary: 'ok' }],
      findings: findings.map((f) => ({
        fingerprint: f.fingerprint,
        issueId: f.issueId,
        category: 'code' as const,
        severity: 'warn' as const,
        title: `finding ${f.fingerprint}`,
        evidence: 'token=sk-secret123456',
        firstSeenAt: f.firstSeenAt ?? '2027-01-01T00:30:00Z',
        status: f.status ?? 'open',
      })),
    });

  test('schema 合法、脱敏、runId 稳定且重复运行不重复 Issue', () => {
    const run = makeRun([{ fingerprint: 'fp-1', issueId: '#1' }]);
    expect(validateSelfCheckRun(run)).toEqual([]);
    expect(run.findings[0].evidence).not.toContain('sk-secret123456');
    const same = makeRun([{ fingerprint: 'fp-1', issueId: '#1' }]);
    expect(same.runId).toBe(run.runId);
    const dedup = dedupeFindingsByFingerprint([
      ...run.findings,
      { ...run.findings[0], issueId: undefined },
    ]);
    expect(dedup.unique).toHaveLength(1);
    expect(dedup.duplicates).toHaveLength(1);
    expect(dedup.unique[0].issueId).toBe('#1');
  });

  test('跨轮基线区分 new/still_open/fixed/regressed/stale', () => {
    const prev = makeRun([
      { fingerprint: 'fp-open' },
      { fingerprint: 'fp-fixed', status: 'fixed' },
      { fingerprint: 'fp-stale', status: 'fixed' },
    ]);
    const cur = makeRun([
      { fingerprint: 'fp-open' },
      { fingerprint: 'fp-fixed' },
      { fingerprint: 'fp-new' },
    ]);
    const diff = compareSelfCheckRuns(prev, cur);
    const byFp = Object.fromEntries(
      diff.entries.map((e) => [e.fingerprint, e.status])
    );
    expect(byFp['fp-open']).toBe('still_open');
    expect(byFp['fp-fixed']).toBe('regressed');
    expect(byFp['fp-new']).toBe('new');
    expect(byFp['fp-stale']).toBe('stale');
    expect(diff.summary).toEqual({
      new: 1,
      still_open: 1,
      fixed: 0,
      regressed: 1,
      stale: 1,
    });
  });

  test('修复提交前证据被窗口切分丢弃', () => {
    const findings = makeRun([
      { fingerprint: 'fp-old', firstSeenAt: '2027-01-01T00:10:00Z' },
      { fingerprint: 'fp-new', firstSeenAt: '2027-01-01T00:40:00Z' },
    ]).findings;
    const { kept, droppedBeforeFix } = filterFindingsAfterCommit(
      findings,
      '2027-01-01T00:30:00Z'
    );
    expect(droppedBeforeFix.map((f) => f.fingerprint)).toEqual(['fp-old']);
    expect(kept.map((f) => f.fingerprint)).toEqual(['fp-new']);
  });
});
