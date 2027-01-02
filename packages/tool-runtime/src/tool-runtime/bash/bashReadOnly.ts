/**
 * Bash 工具的只读判定（P1，issue #2975）。
 *
 * 背景：任意 `powershell -Command "Get-ChildItem ..."` 在 BashTool 中被当作非只读命令，
 * 每次都要进入 Windows Low IL 写隔离并支付 grant/revoke 固定开销（实测 1–2s）；
 * 内层脚本已有保守的 PowerShell 只读分析器，无需重复支付。
 *
 * 安全边界：只对「可证明的单条 PowerShell 包裹（可选只读 cd 前缀）」复用
 * `isPowerShellReadOnlyCommand`；`-EncodedCommand`、多段命令、写 cmdlet、任意 node 脚本
 * 一律维持非只读。判定为只读后才允许跳过写隔离，口径与 PowerShellTool 同源。
 */
import { isReadOnlyBashCommand } from '@openliri/infra/security';
import { isPowerShellReadOnlyCommand } from '../PowerShellTool/powerShellReadOnly';
import {
  inspectPowerShellWrapper,
  isDelegatedPowerShellCommand,
} from './powerShellWrapper';

/** 是否是可证明只读的单条 PowerShell 包裹命令 */
export function isReadOnlyPowerShellWrapperForBash(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  if (!isDelegatedPowerShellCommand(command)) return false;
  const inspection = inspectPowerShellWrapper(command);
  if (
    !inspection.matched ||
    inspection.opaque ||
    inspection.scripts.length !== 1
  ) {
    return false;
  }
  return isPowerShellReadOnlyCommand(inspection.scripts[0] ?? '');
}

/** BashTool 执行门控（是否可跳过写隔离）使用的只读判据 */
export function isBashExecutionReadOnly(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  return (
    isReadOnlyBashCommand(command) ||
    isReadOnlyPowerShellWrapperForBash(command)
  );
}
