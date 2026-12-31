/**
 * PowerShell 结果格式化与失败归因（Task 4 文件拆分）。
 *
 * 纯结果/错误映射函数集中于此，PowerShellTool 保留同名 re-export 以兼容既有测试与调用方。
 */
import { createFailureResult } from '@openliri/tool-base/utils/ToolUtils';
import type { ToolFailureKind } from '@openliri/infra/utils/toolContract/ToolResult';
import { isExpectedNonzeroExit } from '../bash/exitSemantics';
import type { PowerShellRunResult } from './powershellWindowsSandbox';

/**
 * F7b（2026-10-27）：把 PowerShell 执行失败报文整理成**可诊断**形态。
 *
 * 真机实测（Liri 报告 P2-1）失败报文只剩 `pwsh -NoProfile … -EncodedCommand <base64>`，
 * 既看不到脚本也看不到 stderr ⇒ 模型/用户无法定位。这里做两件事：
 * ① 把 `-EncodedCommand <base64>` 换成**真实脚本预览**（压缩空白、截断 120 字）；
 * ② 有 stderr 时回填**末 40 行**（`exec` 的错误对象才带 stderr，取不到就不追加，不臆造）。
 *
 * 抽成纯函数是为了让这段"只能等真机失败才能看"的逻辑有自动化用例
 * （原先内联在 `execute` 的 catch 里，无法单测）。
 */
export function describePowerShellFailure(
  errorMessage: string,
  commandPreview: string,
  streams: { stdout?: string; stderr?: string } = {}
): string {
  let failureDetail = errorMessage;
  if (failureDetail.includes('-EncodedCommand')) {
    failureDetail = failureDetail.replace(
      /-EncodedCommand\s+\S+/,
      `-Command "<脚本预览: ${commandPreview.replace(/\s+/g, ' ').slice(0, 120)}>"`
    );
  }
  // P1-4（2026-12-08）：非零退出时 stdout 也是有效证据（如测试汇总）。
  const stdoutText =
    typeof streams.stdout === 'string' ? streams.stdout.trim() : '';
  if (stdoutText) {
    const stdoutTail = stdoutText.split(/\r?\n/).slice(-40).join('\n');
    failureDetail += `\n[stdout]\n${stdoutTail}`;
  }
  const stderrText =
    typeof streams.stderr === 'string' ? streams.stderr.trim() : '';
  if (stderrText) {
    const stderrTail = stderrText.split(/\r?\n/).slice(-40).join('\n');
    failureDetail += `\n[stderr]\n${stderrTail}`;
  }
  return failureDetail;
}

/**
 * 「退出码为 0，但写操作被沙箱拒绝」的失败结果（2026-11-28，11-26 盘点 §7.10）。
 */
export function buildSandboxWriteDeniedResult(
  stderr: string,
  executionTime: number
): ReturnType<typeof createFailureResult> {
  const stderrTail = stderr.split(/\r?\n/).slice(-40).join('\n');
  return createFailureResult(
    'PowerShell 命令退出码为 0，但 stderr 出现拒绝访问 ⇒ 写操作被沙箱拒绝，请改写到工作区内或调整目标。［sandbox_denied: write］' +
      (stderrTail ? `\n[stderr]\n${stderrTail}` : ''),
    {
      executionTime,
      failureKind: 'sandbox_write_denied',
      metadata: {
        errorCategory: 'security',
        errorCode: 'SANDBOX_WRITE_DENIED',
        securityIntercepted: true,
        sandboxDenied: 'write',
        exitCode: 0,
      },
    }
  );
}

/**
 * PowerShell 失败归类（与 bash 的 `expected_nonzero_exit` 同口径）。
 */
export function resolvePowerShellFailureKind(params: {
  command?: string;
  exitCode?: number;
  isTimeout: boolean;
  sandboxInitDenied: boolean;
  /** 沙箱初始化拒绝的具体原因：Low 完整性标签 ⇒ 专用环境阻塞分类 */
  integrityBlocked?: boolean;
  sandboxWriteDenied: boolean;
  readOnly?: boolean;
  stderr?: string;
}): ToolFailureKind {
  if (params.isTimeout) return 'tool_error';
  if (params.sandboxInitDenied) {
    return params.integrityBlocked === true
      ? 'sandbox_integrity_blocked'
      : 'safety_blocked';
  }
  if (params.sandboxWriteDenied) return 'sandbox_write_denied';
  if (
    params.exitCode === 1 &&
    params.readOnly === true &&
    !(params.stderr ?? '').trim() &&
    /-(?:ErrorAction|EA)\s+(?:SilentlyContinue|Ignore)\b/i.test(
      params.command ?? ''
    )
  ) {
    return 'expected_nonzero_exit';
  }
  if (
    isExpectedNonzeroExit({
      ...(params.command !== undefined ? { command: params.command } : {}),
      ...(params.exitCode !== undefined ? { exitCode: params.exitCode } : {}),
    })
  ) {
    return 'expected_nonzero_exit';
  }
  return 'tool_error';
}

/**
 * 将 PowerShell 沙箱 `refused` 结果映射为工具失败结果。
 */
export function buildPowerShellSandboxRefusalResult(
  runResult: Extract<PowerShellRunResult, { kind: 'refused' }>,
  executionTime: number
): ReturnType<typeof createFailureResult> {
  const integrityBlocked = runResult.reason === 'integrity-blocked';
  return createFailureResult(runResult.message, {
    executionTime,
    failureKind: integrityBlocked
      ? 'sandbox_integrity_blocked'
      : 'env_unavailable',
    metadata: {
      errorCategory: 'security',
      errorCode: runResult.errorCode,
      securityIntercepted: true,
    },
  });
}
