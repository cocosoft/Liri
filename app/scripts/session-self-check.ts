/**
 * 结构化只读会话自检（Phase D）：读取 runtime-health.json（限定文件，不递归扫描），
 * 输出固定 schema JSON + 跨轮基线分类（new/still_open/fixed/regressed/stale）。
 *
 * 用法：
 *   bun run scripts/session-self-check.ts \
 *     --health=<runtime-health.json> [--baseline=<baseline.json>] [--repo-commit=<sha>]
 */
import { runRuntimeHealthSelfCheck } from '@modules/session/kernel/SessionSelfCheckHarness';

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

const healthFilePath = arg('health');
if (!healthFilePath) {
  process.stderr.write('缺少必填参数 --health=<runtime-health.json>\n');
  process.exit(1);
}
const repoCommit = arg('repo-commit') ?? 'unknown';
const baselinePath = arg('baseline');
const logPath = arg('log');
const afterCommit = arg('after-commit');
const maxLinesRaw = arg('max-lines');
const maxBytesRaw = arg('max-bytes');
const apiBase = arg('api');

async function fetchSessionsLite(): Promise<
  Array<Record<string, unknown>> | undefined
> {
  if (!apiBase) return undefined;
  const url = `${apiBase.replace(/\/$/, '')}/v1/sessions?lite=true&includeArchived=true`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`sessions probe HTTP ${res.status}`);
  const json = (await res.json()) as unknown;
  return Array.isArray(json)
    ? (json as Array<Record<string, unknown>>)
    : undefined;
}

async function fetchHealthReport(): Promise<
  Record<string, unknown> | undefined
> {
  if (!apiBase) return undefined;
  const res = await fetch(`${apiBase.replace(/\/$/, '')}/v1/health/report`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`health report probe HTTP ${res.status}`);
  const json = (await res.json()) as unknown;
  return json && typeof json === 'object' && !Array.isArray(json)
    ? (json as Record<string, unknown>)
    : undefined;
}

Promise.all([fetchSessionsLite(), fetchHealthReport()])
  .then(([sessionsLite, healthReport]) =>
    runRuntimeHealthSelfCheck({
      healthFilePath,
      repoCommit,
      ...(sessionsLite ? { sessionsLite } : {}),
      ...(healthReport ? { healthReport } : {}),
      ...(baselinePath ? { baselinePath } : {}),
  ...(afterCommit
    ? {
        window: {
          start: new Date().toISOString(),
          end: new Date().toISOString(),
          afterCommit,
        },
      }
    : {}),
  ...(logPath
    ? {
        logScan: {
          filePath: logPath,
          ...(maxLinesRaw ? { maxLines: Number(maxLinesRaw) } : {}),
          ...(maxBytesRaw ? { maxBytes: Number(maxBytesRaw) } : {}),
        },
      }
    : {}),
    })
  )
  .then((result) => {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  })
  .catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
