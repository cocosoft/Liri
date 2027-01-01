/**
 * 会话内核维护 CLI（阶段 P3，2026-12-22）。
 *
 * 用法（在 app/ 下运行）：
 *   bun run scripts/session-kernel-maintenance.ts <command> \
 *     --legacy-dir=<旧会话目录> --kernel-dir=<内核会话目录> \
 *     [--policy=<canary 策略文件>] [--session-id=<会话ID>] [--execute]
 *
 * 命令：
 *   preflight  只读预检（inventory + 影子 + canary 门禁）
 *   migrate    批量迁移（默认 dry-run；--execute 才写入）
 *   shadow     目录级只读影子扫描
 *   rollback   单会话回退（反向导出旧投影 + 写 disableList；需 --session-id 与 --policy）
 *   status     只读健康/soak 观测快照（内核会话可读性/代数分布/策略状态）
 *   verify     单会话格式/代际只读校验（--session-id）
 *   rollback-generation 代际回退（--session-id --target-generation；默认 dry-run，--execute 才落盘）
 *   doctor     只读健康/故障指标快照（不修改磁盘）
 *   compress   冷日志压缩（默认 dry-run；--session-id 可选；--execute 才落盘）
 *   soak       只读 soak 门禁（失败/告警结构化输出，不修改磁盘）
 *   upgrade-format 批量升级会话日志格式（默认 dry-run；--execute 才落盘）
 *   diff       单会话只读 canonical 差分（定位首个分歧消息/字段；--html 附加报告）
 *   bisect     单会话只读分段前缀二分（legacy events.jsonl vs 内核事件，定位首个分歧段）
 *   replay     单会话只读回放校验（冷派生 vs legacy 导出 vs 目录投影）
 *
 * 输出：结构化 JSON 到 stdout；失败信息到 stderr 并置退出码 1。
 */
import {
  SESSION_KERNEL_COMMAND,
  runSessionKernelMaintenance,
  type SessionKernelCommand,
  type SessionKernelMaintenanceOptions,
} from '@modules/session/kernel/SessionKernelMaintenance';

const HELP = `用法:
  bun run scripts/session-kernel-maintenance.ts <preflight|migrate|shadow|rollback|status|verify|rollback-generation|doctor|compress|soak|recover|promote|cleanup-legacy|upgrade-format|diff> \\
    [--html] \\
    --legacy-dir=<旧会话目录> --kernel-dir=<内核会话目录> \\
    [--policy=<策略文件>] [--session-id=<会话ID>] [--target-generation=<N>] [--limit=<N>] [--runtime-health=<health/report.json>] [--backup-dir=<目录>] [--execute] [--allow-target-ahead]
`;

function parseArgs(argv: string[]): SessionKernelMaintenanceOptions {
  const values: Record<string, string> = {};
  let command = '';
  let execute = false;
  let allowTargetAheadOfDefault = false;
  let htmlReport = false;
  let windowRadius = 0;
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
    if (arg === '--allow-target-ahead') {
      allowTargetAheadOfDefault = true;
      continue;
    }
    if (arg === '--html') {
      htmlReport = true;
      continue;
    }
    if (arg.startsWith('--window=')) {
      const parsed = Number.parseInt(arg.slice('--window='.length), 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error('--window 须为非负整数');
      }
      windowRadius = parsed;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        values[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const value = argv[i + 1];
        if (!value || value.startsWith('--')) {
          throw new Error(`缺少参数值: ${arg}`);
        }
        values[key] = value;
        i += 1;
      }
      continue;
    }
    if (!command) {
      command = arg;
      continue;
    }
    throw new Error(`无法识别的参数: ${arg}`);
  }
  if (
    command !== SESSION_KERNEL_COMMAND.preflight &&
    command !== SESSION_KERNEL_COMMAND.migrate &&
    command !== SESSION_KERNEL_COMMAND.shadow &&
    command !== SESSION_KERNEL_COMMAND.rollback &&
    command !== SESSION_KERNEL_COMMAND.status &&
    command !== SESSION_KERNEL_COMMAND.verify &&
    command !== SESSION_KERNEL_COMMAND.rollbackGeneration &&
    command !== SESSION_KERNEL_COMMAND.doctor &&
    command !== SESSION_KERNEL_COMMAND.compress &&
    command !== SESSION_KERNEL_COMMAND.soak &&
    command !== SESSION_KERNEL_COMMAND.recover &&
    command !== SESSION_KERNEL_COMMAND.promote &&
    command !== SESSION_KERNEL_COMMAND.cleanupLegacy &&
    command !== SESSION_KERNEL_COMMAND.upgradeFormat &&
    command !== SESSION_KERNEL_COMMAND.diff &&
    command !== SESSION_KERNEL_COMMAND.bisect &&
    command !== SESSION_KERNEL_COMMAND.replay
  ) {
    throw new Error(
      `未知命令: ${command || '(空)'}，可选: preflight|migrate|shadow|rollback|status|verify|rollback-generation|doctor|compress|soak|recover|promote|cleanup-legacy|upgrade-format`
    );
  }
  const legacyDir = values['legacy-dir'];
  const kernelDir = values['kernel-dir'];
  if (!legacyDir) throw new Error('缺少必填参数 --legacy-dir');
  if (!kernelDir) throw new Error('缺少必填参数 --kernel-dir');
  if (
    values['limit'] !== undefined &&
    (!Number.isInteger(Number.parseInt(values['limit'], 10)) ||
      Number.parseInt(values['limit'], 10) < 1)
  ) {
    throw new Error('--limit 须为正整数');
  }
  return {
    command: command as SessionKernelCommand,
    legacySessionsDir: legacyDir,
    kernelSessionsDir: kernelDir,
    ...(values['policy'] ? { policyFilePath: values['policy'] } : {}),
    ...(values['session-id'] ? { sessionId: values['session-id'] } : {}),
    ...(values['target-generation']
      ? { targetGeneration: Number.parseInt(values['target-generation'], 10) }
      : {}),
    ...(values['limit'] ? { limit: Number.parseInt(values['limit'], 10) } : {}),
    ...(values['runtime-health']
      ? { runtimeHealthFilePath: values['runtime-health'] }
      : {}),
    ...(values['backup-dir'] ? { backupDir: values['backup-dir'] } : {}),
    execute,
    ...(allowTargetAheadOfDefault ? { allowTargetAheadOfDefault: true } : {}),
    ...(htmlReport ? { htmlReport: true } : {}),
    ...(windowRadius > 0 ? { window: windowRadius } : {}),
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const result = await runSessionKernelMaintenance(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(
    `${err instanceof Error ? err.message : String(err)}\n${HELP}`
  );
  process.exitCode = 1;
});
