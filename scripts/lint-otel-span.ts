#!/usr/bin/env bun
/**
 * lint-otel-span.ts — OTel span 生命周期统一门禁（P0-1，2026-12-09）
 *
 * 判据：**禁止**直接调用 `.startSpan(`（含 `otel.startSpan(...)` / `tracer.startSpan(...)`）。
 * 统一入口：
 * - 异步/有明确生命周期：`OTelTracing.withSpan(name, attrs, fn)`；
 * - 需要手动管理（长生命周期、生成器、分支收尾）：`startSpanSafe` + `endSpanSafe`。
 *
 * 为什么：可观测性代码**不得影响主流程**，且手写 `start/end + try/catch` 极易漏掉
 * 取消/异常/提前返回路径（Kimi 复查 #1/#3/#4 同源）。安全入口在
 * `packages/infra/src/monitoring/otel/OTelTracing.ts`。
 *
 * 白名单（**实现自身**，允许直接调用底层 tracer）：
 * - `packages/infra/src/monitoring/otel/OTelTracing.ts` 与 `client/src/monitoring/otel/OTelTracing.ts`
 * - `packages/kernel/src/core/spi/OTelService.ts`（SPI 适配层）
 *
 * 棘轮：存量裸调用收编基线 `hardcode-gate-baseline.json` 的 `lint:otel-span` 分节，
 * **只减不增**；新增/扩大 ⇒ `exit 1`。播种/下调：
 * `HARDCODE_GATE_BASELINE_WRITE=1 bun run scripts/lint-otel-span.ts`。
 *
 * 运行：`cd app && bun run lint:otel-span`
 */
import {
  collectFiles,
  isCommentLine,
  ratchet,
  readLines,
  report,
  toRel,
} from './lib/hardcodeScan';

/** 裸 `startSpan` 调用（方法名后紧跟 `(`；不匹配 `startSpanSafe`） */
const BARE_START_SPAN_RE = /\.startSpan\s*\(/;

/** 允许直接调用 tracer 的实现文件（片段匹配，统一 `/` 分隔） */
const ALLOW_FRAGMENTS = [
  'monitoring/otel/OTelTracing.ts',
  // tracing 实现自身：直接持有 OTel Tracer，需保留 dummy span / 去重语义，不能改走 OTelTracing
  'monitoring/tracing/SessionTracing.ts',
  'monitoring/tracing/SpanCoverageRegistry.ts',
  // SPI 组合根适配层：必须原样实现 IOTelTracing.startSpan（返回非空 Span）
  'entrypoints/spiWiring.ts',
  'packages/kernel/src/core/spi/OTelService.ts',
];

function main(): number {
  const counts: Record<string, number> = {};
  const findings: string[] = [];

  for (const abs of collectFiles()) {
    const rel = toRel(abs);
    if (ALLOW_FRAGMENTS.some((fragment) => rel.includes(fragment))) continue;

    const lines = readLines(abs);
    let hits = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (isCommentLine(line)) continue;
      if (!BARE_START_SPAN_RE.test(line)) continue;
      hits += 1;
      findings.push(
        `${rel}:${i + 1}  裸 startSpan（改用 withSpan / startSpanSafe + endSpanSafe）`
      );
    }
    if (hits > 0) counts[`裸startSpan:${rel}`] = hits;
  }

  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  report('otel-span', findings, [
    `统一入口：withSpan（异步）/ startSpanSafe + endSpanSafe（手动管理）；白名单仅 tracer 实现自身`,
    `扫描根：app/src + packages/*/src + client/src；命中 ${total} 处 / ${Object.keys(counts).length} 文件（存量见基线）`,
  ]);

  return ratchet('otel-span', counts);
}

process.exit(main());
