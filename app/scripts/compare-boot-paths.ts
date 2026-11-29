#!/usr/bin/env bun
/**
 * 双轨启动对照（S5，2026-11-29）
 *
 * 上位方案：`.trae/specs/boot-pipeline-switch-plan.md` §4.5 —— **两进程**对照，不在同一进程里
 * 跑两轨（同进程会共享模块缓存与单例状态，测不出真实启动差异）。
 *
 * 做法：同一 `mode` 下分别以 `LIRI_BOOT_PIPELINE` 关/开启动一个隔离实例（各自独立的
 * `LIRI_HOME`，同一端口串行执行），采集：
 * - **就绪面**：`GET /health`（就绪与否）、`GET /v1/tools`（工具数）、`GET /v1/channels/health`
 * - **失败聚合**：日志里的步骤失败（`X 初始化失败（非致命…`）与 error 级别行（按模块归一）
 * - **阶段耗时**：内联轨取 `reportBootCompletion()` 的"启动完成 / 各阶段"行；
 *   管道轨取 `[Boot] 阶段 N/8` 行。两轨**阶段分类法不同**，故阶段表仅作参考，
 *   通过判据用**端到端就绪耗时**（冷启动到 `/health` 200）。
 *
 * 用法（在 `app/` 下）：
 * ```bash
 * bun run scripts/compare-boot-paths.ts                  # 默认 mode=http-only，1 轮
 * bun run scripts/compare-boot-paths.ts --runs 3          # 3 轮取中位数，耗时纳入硬判据
 * bun run scripts/compare-boot-paths.ts --mode daemon     # 需 HTTP 就绪面的模式
 * ```
 *
 * 退出码：0 = 全部判据通过；1 = 任一硬判据未过（耗时判据在 `--runs<3` 时仅告警）。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** 单轨的一次运行采集结果 */
export interface TrackRun {
  track: 'inline' | 'pipeline';
  ready: boolean;
  /** 进程启动 → `/health` 200 的毫秒数（未就绪为 null） */
  readyMs: number | null;
  exitCode: number | null;
  toolTotal: number | null;
  channelsStatus: number | null;
  /** 归一化失败条目（排序后比较） */
  failures: string[];
  /** 本轨自己的阶段表（仅参考） */
  phases: Array<{ label: string; ms: number }>;
  /** 端到端总耗时自报值（内联=`启动完成 (xms)`；管道=各阶段之和） */
  selfReportedTotalMs: number | null;
  /** 最后一次就绪探针的结果（未就绪时用于定位：HTTP 状态码或连接错误） */
  lastProbe: string | null;
  /** 本次运行的原始日志（排查用） */
  logPath: string;
}

/** 解析管道的阶段日志：`[Boot] 阶段 2/8: 配置加载 — 1 ok, 0 fail (50ms)` */
export function parsePipelinePhases(
  text: string
): Array<{ label: string; ms: number }> {
  const re = /\[Boot\] 阶段 \d+\/8: (.+?) — \d+ ok, \d+ fail \((\d+)ms\)/g;
  const out: Array<{ label: string; ms: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ label: m[1], ms: Number(m[2]) });
  }
  return out;
}

/** 解析内联轨 `reportBootCompletion()` 的阶段行：`  T1_module_init: 120.5ms (12.3%)` */
export function parseInlinePhases(
  text: string
): Array<{ label: string; ms: number }> {
  const out: Array<{ label: string; ms: number }> = [];
  for (const line of text.split('\n')) {
    // 日志是 JSON 行，阶段名在 message 里；这里对 message 文本做宽松匹配
    const m = /"message":"\s{2}([A-Za-z0-9_]+): ([\d.]+)ms/.exec(line);
    if (m) out.push({ label: m[1], ms: Number(m[2]) });
  }
  return out;
}

/** 解析内联轨的自报总耗时：`启动完成 (1234ms)` */
export function parseInlineTotalMs(text: string): number | null {
  const m = /启动完成 \((\d+)ms\)/.exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * 归一化失败条目（两轨可比的最小集合）。
 *
 * - 步骤失败：`<name> 初始化失败（非致命…` → `step:<name>`（`ctx.runStep` 的唯一产物）
 * - error 级日志：按 `module` 归并为 `error:<module>`（同一模块多条只算一条，避免噪声放大）
 */
export function collectFailures(text: string): string[] {
  const set = new Set<string>();
  for (const line of text.split('\n')) {
    const step = /"message":"(.+?) 初始化失败（非致命/.exec(line);
    if (step) set.add(`step:${step[1]}`);
    if (/"level":"error"/.test(line)) {
      const mod = /"module":"([^"]+)"/.exec(line);
      set.add(`error:${mod ? mod[1] : 'unknown'}`);
    }
  }
  return [...set].sort();
}

/**
 * 从 `/v1/tools` 响应体取工具数。
 *
 * 该端点当前返回**裸数组**（`[{name,...}, …]`）；为兼容将来包一层 `{tools:[…]}` 的形态，
 * 两种都接受。都不匹配 ⇒ `null`（不让"解析不了"被当成 0 个工具）。
 */
export function extractToolCount(body: unknown): number | null {
  if (Array.isArray(body)) return body.length;
  if (body !== null && typeof body === 'object') {
    const tools = (body as { tools?: unknown }).tools;
    if (Array.isArray(tools)) return tools.length;
  }
  return null;
}

/** 对照判据 */
export interface CompareCheck {
  name: string;
  pass: boolean;
  /** 硬判据为 false ⇒ 仅告警（如样本不足时的耗时比较） */
  hard: boolean;
  detail: string;
}

/** 由两轨结果生成判据（纯函数，便于单测） */
export function compareTracks(
  inline: TrackRun,
  pipeline: TrackRun,
  options: { medianOfRuns?: boolean } = {}
): CompareCheck[] {
  const checks: CompareCheck[] = [];

  checks.push({
    name: '就绪面一致（both ready）',
    pass: inline.ready && pipeline.ready,
    hard: true,
    detail: `inline=${inline.ready} pipeline=${pipeline.ready}`,
  });

  // 工具数必须"已就绪且非空且相等"：0 与 0 相等只能说明两轨都没跑到业务面就绪
  const toolOk =
    inline.toolTotal !== null &&
    pipeline.toolTotal !== null &&
    inline.toolTotal > 0 &&
    inline.toolTotal === pipeline.toolTotal;
  checks.push({
    name: '工具数一致',
    pass: toolOk,
    hard: true,
    detail: `inline=${inline.toolTotal} pipeline=${pipeline.toolTotal}`,
  });

  checks.push({
    name: '通道健康面一致',
    pass:
      inline.channelsStatus !== null &&
      inline.channelsStatus === pipeline.channelsStatus,
    hard: true,
    detail: `inline=${inline.channelsStatus} pipeline=${pipeline.channelsStatus}`,
  });

  const sameFailures =
    inline.failures.length === pipeline.failures.length &&
    inline.failures.every((f, i) => f === pipeline.failures[i]);
  checks.push({
    name: '失败集相等',
    pass: sameFailures,
    hard: true,
    detail: sameFailures
      ? `${inline.failures.length} 条一致`
      : `inline=[${inline.failures.join(', ')}] pipeline=[${pipeline.failures.join(', ')}]`,
  });

  const hardTiming = options.medianOfRuns === true;
  if (
    inline.readyMs !== null &&
    pipeline.readyMs !== null &&
    inline.readyMs > 0
  ) {
    const ratio = pipeline.readyMs / inline.readyMs;
    checks.push({
      name: '就绪耗时不劣化 >20%',
      // 单轮样本噪声大 ⇒ 仅在多轮（中位数）时作为硬判据
      pass: ratio <= 1.2,
      hard: hardTiming,
      detail: `inline=${inline.readyMs}ms pipeline=${pipeline.readyMs}ms ratio=${ratio.toFixed(2)}${hardTiming ? '' : '（单轮样本，仅告警）'}`,
    });
  } else {
    checks.push({
      name: '就绪耗时不劣化 >20%',
      pass: false,
      hard: false,
      detail: '缺少就绪耗时样本（未就绪）',
    });
  }

  return checks;
}

/** CLI 参数 */
interface CliOptions {
  runs: number;
  port: number;
  mode: string;
  timeoutMs: number;
  out: string;
}

function parseArgs(argv: string[]): CliOptions {
  const appDir = resolve(import.meta.dir, '..');
  const opts: CliOptions = {
    runs: 1,
    port: 18998,
    mode: 'http-only',
    timeoutMs: 120_000,
    out: join(appDir, 'docs', 'boot-paths-compare.json'),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => argv[++i] ?? '';
    if (arg === '--runs') opts.runs = Math.max(1, Number(next()) || 1);
    else if (arg === '--port') opts.port = Number(next()) || opts.port;
    else if (arg === '--mode') opts.mode = next() || opts.mode;
    else if (arg === '--timeout')
      opts.timeoutMs = Number(next()) || opts.timeoutMs;
    else if (arg === '--out') opts.out = resolve(next());
  }
  return opts;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

async function fetchStatus(url: string): Promise<number | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return res.status;
  } catch {
    return null;
  }
}

/** 跑一轨（一个隔离实例） */
async function runTrack(
  track: 'inline' | 'pipeline',
  opts: CliOptions
): Promise<TrackRun> {
  const appDir = resolve(import.meta.dir, '..');
  const repoRoot = resolve(appDir, '..');
  const home = mkdtempSync(join(tmpdir(), `boot-cmp-${track}-`));
  const logPath = join(home, 'run.log');
  // 模式是**位置参数**（`daemon` / `mcp` / `test` / `healthcheck`）；`http-only` 是标志
  const modeArgs = opts.mode === 'http-only' ? ['--http-only'] : [opts.mode];

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LIRI_HOME: home,
    LIRI_DATA_DIR: join(home, 'data'),
    LIRI_HTTP_PORT: String(opts.port),
    LIRI_PROJECT_DIR: repoRoot,
  };
  if (track === 'pipeline') env.LIRI_BOOT_PIPELINE = '1';
  else delete env.LIRI_BOOT_PIPELINE;

  const started = Date.now();
  const child = spawn(
    process.execPath,
    ['run', 'src/pyapp.ts', '--project-dir', repoRoot, ...modeArgs],
    { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const chunks: Buffer[] = [];
  child.stdout?.on('data', (d: Buffer) => chunks.push(d));
  child.stderr?.on('data', (d: Buffer) => chunks.push(d));

  let exited = false;
  let exitCode: number | null = null;
  const exitPromise = new Promise<void>((resolveExit) => {
    child.on('exit', (code) => {
      exited = true;
      exitCode = code ?? null;
      resolveExit();
    });
  });

  let ready = false;
  let readyMs: number | null = null;
  let toolTotal: number | null = null;
  let lastProbe: string | null = null;
  const deadline = started + opts.timeoutMs;
  // 就绪判据 = **业务面**可服务（`/v1/tools` 200），不是 HTTP 刚 listen：
  // 后者在 `_appReady` 置位前对业务端点仍返回 503（实测：仅等 /health 会拿到 tools=0）。
  while (Date.now() < deadline && !exited) {
    try {
      const res = await fetch(`http://127.0.0.1:${opts.port}/v1/tools`, {
        signal: AbortSignal.timeout(5000),
      });
      lastProbe = `HTTP ${res.status}`;
      if (res.status === 200) {
        const count = extractToolCount(await res.json());
        if (count !== null) {
          ready = true;
          readyMs = Date.now() - started;
          toolTotal = count;
          break;
        }
        lastProbe = 'HTTP 200 但响应无法解析出工具列表';
      } else {
        // 未消费的 body 会占住连接 ⇒ 显式丢弃
        void res.arrayBuffer().catch(() => undefined);
      }
    } catch (err) {
      // 端口未就绪 / 连接被拒 ⇒ 继续等
      lastProbe = `连接失败: ${String(err).slice(0, 80)}`;
    }
    await sleep(300);
  }

  let channelsStatus: number | null = null;
  if (ready) {
    channelsStatus = await fetchStatus(
      `http://127.0.0.1:${opts.port}/v1/channels/health`
    );
  }

  // 收尾：SIGTERM → 10s 宽限 → SIGKILL（与单实例锁的僵尸判定同口径）
  if (!exited) {
    try {
      child.kill('SIGTERM');
    } catch {
      // 已退出
    }
    const killDeadline = Date.now() + 10_000;
    while (!exited && Date.now() < killDeadline) await sleep(200);
    if (!exited) {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已退出
      }
    }
  }
  await Promise.race([exitPromise, sleep(5_000)]);

  const text = Buffer.concat(chunks).toString('utf8');
  writeFileSync(logPath, text, 'utf8');

  const phases =
    track === 'pipeline' ? parsePipelinePhases(text) : parseInlinePhases(text);

  return {
    track,
    ready,
    readyMs,
    exitCode,
    toolTotal,
    channelsStatus,
    failures: collectFailures(text),
    phases,
    selfReportedTotalMs:
      track === 'pipeline'
        ? phases.reduce((sum, p) => sum + p.ms, 0)
        : parseInlineTotalMs(text),
    lastProbe,
    logPath,
  };
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  console.log(
    `[compare] 双轨启动对照：mode=${opts.mode} runs=${opts.runs} port=${opts.port}`
  );

  const inlineReady: number[] = [];
  const pipelineReady: number[] = [];
  let inlineRun: TrackRun | null = null;
  let pipelineRun: TrackRun | null = null;

  for (let i = 0; i < opts.runs; i++) {
    // 交替先后顺序，降低"先跑者冷/后跑者热"的系统性偏差
    const order: Array<'inline' | 'pipeline'> =
      i % 2 === 0 ? ['inline', 'pipeline'] : ['pipeline', 'inline'];
    for (const track of order) {
      const run = await runTrack(track, opts);
      console.log(
        `[compare] run ${i + 1}/${opts.runs} ${track}: ready=${run.ready} readyMs=${run.readyMs} tools=${run.toolTotal} failures=${run.failures.length}${run.ready ? '' : ` probe=${run.lastProbe ?? 'n/a'}`}`
      );
      if (track === 'inline') {
        inlineRun = run;
        if (run.readyMs !== null) inlineReady.push(run.readyMs);
      } else {
        pipelineRun = run;
        if (run.readyMs !== null) pipelineReady.push(run.readyMs);
      }
    }
  }

  if (!inlineRun || !pipelineRun) {
    console.error('[compare] 缺少任一轨的结果，无法对照');
    return 1;
  }

  // 多轮时用中位数替换单次耗时，再走同一套判据
  const inlineMs = median(inlineReady) ?? inlineRun.readyMs;
  const pipelineMs = median(pipelineReady) ?? pipelineRun.readyMs;
  const checks = compareTracks(
    { ...inlineRun, readyMs: inlineMs },
    { ...pipelineRun, readyMs: pipelineMs },
    { medianOfRuns: opts.runs >= 3 }
  );

  const report = {
    generatedAt: new Date().toISOString(),
    mode: opts.mode,
    runs: opts.runs,
    inline: { ...inlineRun, readyMs: inlineMs },
    pipeline: { ...pipelineRun, readyMs: pipelineMs },
    checks,
    pass: checks.filter((c) => c.hard).every((c) => c.pass),
  };

  mkdirSync(resolve(opts.out, '..'), { recursive: true });
  writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('[compare] 判据：');
  for (const c of checks) {
    const mark = c.pass ? '✅' : c.hard ? '❌' : '⚠️';
    console.log(`  ${mark} ${c.name} — ${c.detail}`);
  }
  console.log(`[compare] 报告已写入: ${opts.out}`);
  console.log(
    `[compare] 结论: ${report.pass ? '通过' : '未通过'}（硬判据 ${checks.filter((c) => c.hard).length} 条）`
  );
  if (!report.pass) {
    console.log(
      `[compare] 原始日志: ${inlineRun.logPath} | ${pipelineRun.logPath}`
    );
  }
  return report.pass ? 0 : 1;
}

if (import.meta.main) {
  void main().then((code) => process.exit(code));
}
