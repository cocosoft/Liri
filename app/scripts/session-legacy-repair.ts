/**
 * 旧格式会话事件日志崩溃修复 CLI（默认 dry-run）。
 *
 * 用法（在 app/ 下运行）：
 *   bun run scripts/session-legacy-repair.ts --sessions-root=<sessions目录> [--session-id=<会话ID>] [--execute]
 *   bun run scripts/session-legacy-repair.ts --sessions-root=<sessions目录> --report
 *   bun run scripts/session-legacy-repair.ts --sessions-root=<sessions目录> --audit
 *
 * 默认只读预检；加 --execute 才追加 request/end / turn/end 修复事件；
 * --report 只输出旧会话收口统计；--audit 只输出历史不变量违规审计，不执行修复。
 */
import {
  runLegacySessionRepair,
  type LegacySessionRepairOptions,
} from '@modules/session/storage/LegacySessionRepair';
import { buildLegacySessionUsageReport } from '@modules/session/storage/LegacySessionUsageReport';
import { auditLegacySessionInvariants } from '@modules/session/storage/LegacySessionInvariantAudit';

const HELP = `用法:
  bun run scripts/session-legacy-repair.ts --sessions-root=<sessions目录> [--session-id=<会话ID>] [--execute]
  bun run scripts/session-legacy-repair.ts --sessions-root=<sessions目录> --report
  bun run scripts/session-legacy-repair.ts --sessions-root=<sessions目录> [--session-id=<会话ID>] --audit
`;

function parseArgs(
  argv: string[]
): LegacySessionRepairOptions & { report?: boolean; audit?: boolean } {
  const values: Record<string, string> = {};
  let execute = false;
  let report = false;
  let audit = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    }
    if (arg === '--execute') {
      execute = true;
      continue;
    }
    if (arg === '--report') {
      report = true;
      continue;
    }
    if (arg === '--audit') {
      audit = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        values[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const value = argv[i + 1];
        if (!value || value.startsWith('--')) {
          throw new Error(`缺少参数值: ${arg}`);
        }
        values[arg.slice(2)] = value;
        i += 1;
      }
      continue;
    }
    throw new Error(`无法识别的参数: ${arg}`);
  }
  const sessionsRoot = values['sessions-root'];
  if (!sessionsRoot) {
    throw new Error('缺少必填参数 --sessions-root');
  }
  return {
    sessionsRoot,
    ...(values['session-id'] ? { sessionId: values['session-id'] } : {}),
    execute,
    ...(report ? { report: true } : {}),
    ...(audit ? { audit: true } : {}),
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.report) {
    const report = await buildLegacySessionUsageReport(options.sessionsRoot);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  if (options.audit) {
    const audit = await auditLegacySessionInvariants({
      sessionsRoot: options.sessionsRoot,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    });
    process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`);
    return;
  }
  const result = await runLegacySessionRepair(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(
    `${err instanceof Error ? err.message : String(err)}\n${HELP}`,
  );
  process.exitCode = 1;
});
