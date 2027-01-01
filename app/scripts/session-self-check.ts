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

runRuntimeHealthSelfCheck({
  healthFilePath,
  repoCommit,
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
  .then((result) => {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  })
  .catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
